/**
 * content-guardrails.js — severity-graded content-policy checks that run on
 * every drafted body (any content action), complementing the existing gates:
 *   - claims-ledger-validator: local claims trace to facts (facts-gated only)
 *   - uniqueness-gate: sibling similarity
 *   - content-quality-gate: redaction (phone/email), schema, structure
 *   - seo-completion-gate: P0/P1/P2 SEO findings (supporting-blog)
 *
 * This module covers the page-policy gaps the audit found ABSENT or
 * blog-only:
 *   P0 HARDCODED_PRICE          — dollar figures in body (must link to calculator)
 *   P0 BRAND_TOKEN_LEAK         — literal "Waves Pest Control" on a multi-domain
 *                                 page instead of the {{brandName}} token
 *   P0 FAQ_BLOCKED_SERVICE      — an FAQ section on a service whose FAQs are
 *                                 policy-blocked (bed bug, cockroach, rodent, …)
 *   P0 DISALLOWED_EXTERNAL_LINK — a link/URL pointing off the hub/spoke fleet
 *                                 (spam/injection guard — unapproved sources block)
 *   P0/P1 affiliate family      — <AffiliateLink product="…"> components
 *                                 (owner monetization pilot) resolve only
 *                                 owner-approved registry products, on
 *                                 eligible blog post types, with disclosure,
 *                                 current yellow-class label review, ≤3 per
 *                                 post, a Waves service CTA present, and
 *                                 refreshes never add one (see
 *                                 affiliateComponentFindings)
 *   P2 KEYWORD_STUFFING         — primary keyword density above threshold
 *   P2 AI_TELL_PHRASES          — stock multi-word AI phrases ("delve into",
 *                                 "look no further"…); nudge only, never blocks
 *
 * Phone-number injection is NOT re-checked here — content-quality-gate's
 * redaction hard check already rejects any non-Waves phone in the body.
 *
 * Pure (no I/O). Returns { pass, findings:[{severity,code,message}] }.
 * P0/P1 block; P2 warns.
 */

// Services whose FAQ sections are policy-blocked (per project rule). Matched
// against the opportunity/brief service id or category — both coarse
// categories and full facts-bank ids are covered.
const FAQ_BLOCKED_SERVICES = new Set([
  'bed-bug', 'cockroach', 'rodent', 'spider', 'wasp',
  'termite', 'termite-control', 'drywood',
  'palm', 'tree-shrub', 'tree-shrub-care',
  'lawn-pest', 'lawn-pest-control', 'aeration', 'lawn-aeration',
  'plugging', 'commercial', 'commercial-pest', 'commercial-lawn',
]);

const KEYWORD_DENSITY_MAX = 0.03; // 3% of body words

function finding(severity, code, message) {
  return { severity, code, message };
}

// Dollar amounts: "$95", "$9", "$1,200", "$12500", "95 dollars", "1,200 bucks".
// Comma-grouped thousands MUST be covered — a bare \d{2,5} stops at the comma,
// so "$1,200 per year" (exactly the fabricated-price shape for termite bonds /
// annual plans) produced no finding at all.
// Prefix admits quotes (straight and curly) — generated copy routinely
// QUOTES the amount ("$1,200"), and a start/whitespace/paren-only prefix
// let exactly the fabricated-price shapes this covers slip both gates.
const PRICE_RE_SRC = '(^|[\\s("\'“‘])\\$\\s?(?:\\d{1,3}(?:,\\d{3})+|\\d{1,5})\\b|\\b(?:\\d{1,3}(?:,\\d{3})+|\\d{1,5})\\s+(?:dollars|bucks)\\b';

// Blank every span the renderer drops, with spaces — LENGTH- and
// NEWLINE-PRESERVING so callers keep using the original indices and sentence
// boundaries still split.
//
// PROSE attribution must read what a READER SEES, so it blanks comments AND
// tag markup: `class="other companies charge"` is not attribution any
// customer can see (Codex r7), and neither is a comment (r6). TABLE
// attribution deliberately reads the JSX structure (columns/rows props), so
// it gets the comment-blanked text only — blanking tags there would erase the
// very structure it resolves against.
const COMMENT_SPAN_RE = /\{\s*\/\*[\s\S]*?\*\/\s*\}|<!--[\s\S]*?-->/g;
const blankSpan = (span) => span.replace(/[^\n]/g, ' ');
function blankComments(s) {
  return String(s || '').replace(COMMENT_SPAN_RE, blankSpan);
}

// Tag stripping must be QUOTE-AWARE: a `>` inside an attribute value does not
// end the tag, and a naive /<[^>]*>/ left the remainder of that invisible
// attribute in the text — `<span title="x > Orkin charges a"> $89` then read
// as attribution (pre-push Codex P0, r7). An unterminated tag is left alone.
// Tags that START A NEW RENDERED BLOCK — attribution cannot cross one.
const BLOCK_TAG_RE = /^<\/?(?:p|div|section|article|aside|main|header|footer|nav|figure|figcaption|blockquote|pre|hr|br|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|h[1-6])\b/i;

// Enumerate HTML/JSX tags. Quote-aware AND brace-aware: a ">" inside an
// attribute value or a JSX expression prop — title={"x" > "y"} — is not the
// end of the tag, and treating it as one left the rest of the prop in the
// rendered text (Codex r9 P0). ONE scanner serves every consumer below.
function* eachTag(text) {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '<') continue;
    const m = /^<(\/?)([a-zA-Z][\w-]*)/.exec(text.slice(i, i + 64));
    if (!m) continue;
    // "<https://…>" is a Markdown AUTOLINK, not a tag named "https" —-
    // treating it as markup cost a legitimate citation its allowance
    // (Codex).
    if (text[i + m[0].length] === ':') continue;
    let j = i + m[0].length;
    let braceDepth = 0;
    for (; j < text.length; j += 1) {
      const ch = text[j];
      if (ch === '"' || ch === "'" || ch === '`') {
        const quote = ch;
        j += 1;
        while (j < text.length && text[j] !== quote) j += text[j] === '\\' ? 2 : 1;
        continue;
      }
      if (ch === '{') { braceDepth += 1; continue; }
      if (ch === '}') { braceDepth -= 1; continue; }
      if (ch === '>' && braceDepth === 0) break;
    }
    if (j >= text.length) return;
    yield {
      start: i, end: j, name: m[2].toLowerCase(), isClose: m[1] === '/',
      attrs: text.slice(i + m[0].length, j),
      selfClosing: text[j - 1] === '/',
    };
    i = j;
  }
}

// An element whose CONTENT a reader may never see. Conservative by design:
// what cannot be proven visible must not supply attribution.
// NATIVELY hidden containers render nothing without any hidden/style/class
// attribute: a <dialog> is closed unless it carries `open`, and <datalist>
// content is never prose (Codex).
const HIDDEN_TAGS = new Set(['template', 'script', 'style', 'noscript', 'datalist']);

// Visibility is decided by what can be PROVEN from the source, and anything
// unprovable counts as hidden. Chasing literal forms lost three rounds in a
// row — `display:none`, then style={{display:"none"}}, then
// aria-hidden={1===1} and {"no"+"ne"} — because a static reader cannot
// evaluate expressions at all. So: a visibility-affecting prop whose value is
// an EXPRESSION is treated as hidden outright, no evaluation attempted
// (Codex r9 P0 ×3). The cost is only a lost EXEMPTION — the price is still
// flagged, which is the safe direction.
// DEFINITELY not rendered — used by the VETO, which must err toward KEEPING
// text. The broad "any styling is unprovable" rule below is right for
// ATTRIBUTION (excluding text costs an exemption) but backwards here:
// erasing styled copy would delete a first-party marker and GRANT the
// exemption. Only certainties qualify (Codex).
// `open={false}` (or {0}/{null}/{undefined}/{''}) is statically NOT open:
// Astro/JSX omits a false boolean attribute, so the <details> renders
// closed (GH r30). A STRING value (`open="false"`) is a truthy boolean
// attribute in HTML and stays open; only a falsy literal MDX expression
// counts as absent. An expression we cannot prove ({isOpen}) counts as
// open here — the certainty walker must never blank possibly-visible text.
// Case-SENSITIVE: JavaScript literals are lowercase; `{FALSE}` is an
// identifier that may be truthy, so it stays unprovable (#3593 r2).
const FALSY_EXPR_RE = /^\{\s*(?:false|0|null|undefined|''|"")\s*\}$/;
// Length-preserving masks over an attrs string so attribute-NAME scans
// cannot match words inside quoted values or {…} expressions (#3593 r2).
// `keepBraces`: mask string contents only (spread detection needs the
// braces themselves visible).
function maskAttrRegions(attrs, { keepBraces = false } = {}) {
  const a = String(attrs || '');
  const out = a.split('');
  for (let i = 0; i < a.length; i += 1) {
    const c = a[i];
    if (c === '"' || c === "'" || c === '`') {
      const q = c;
      let j = i + 1;
      while (j < a.length && a[j] !== q) j += 1;
      for (let k = i + 1; k < j; k += 1) if (out[k] !== '\n') out[k] = ' ';
      i = j;
      continue;
    }
    if (c === '{' && !keepBraces) {
      let d = 0;
      let j = i;
      for (; j < a.length; j += 1) {
        const ch = a[j];
        if (ch === '"' || ch === "'" || ch === '`') { const q = ch; j += 1; while (j < a.length && a[j] !== q) j += a[j] === '\\' ? 2 : 1; continue; }
        if (ch === '{') d += 1;
        else if (ch === '}') { d -= 1; if (d === 0) break; }
      }
      for (let k = i + 1; k < j && k < a.length; k += 1) if (out[k] !== '\n') out[k] = ' ';
      i = j;
      continue;
    }
  }
  return out.join('');
}
// The value that starts at `pos` in the ORIGINAL attrs: a balanced {…}
// expression, a quoted string, or a bare token.
function attrValueAt(attrs, pos) {
  const a = String(attrs || '');
  const ch = a[pos];
  if (ch === '{') {
    let d = 0;
    let j = pos;
    for (; j < a.length; j += 1) {
      const c = a[j];
      if (c === '"' || c === "'" || c === '`') { const q = c; j += 1; while (j < a.length && a[j] !== q) j += a[j] === '\\' ? 2 : 1; continue; }
      if (c === '{') d += 1;
      else if (c === '}') { d -= 1; if (d === 0) break; }
    }
    return a.slice(pos, Math.min(j + 1, a.length));
  }
  if (ch === '"' || ch === "'" || ch === '`') {
    const end = a.indexOf(ch, pos + 1);
    return end === -1 ? a.slice(pos) : a.slice(pos, end + 1);
  }
  // HTML permits `/` INSIDE an unquoted value (`url(/x);display:none`) —
  // only the tag's trailing self-closing slash terminates it (#3595 r1).
  let tok = (a.slice(pos).match(/^[^\s>]*/) || [''])[0];
  if (pos + tok.length === a.length && tok.endsWith('/')) tok = tok.slice(0, -1);
  return tok;
}
// A spread ({...props}) can carry `open`, so its presence makes the final
// value unprovable — and the certainty walker must then treat the element
// as OPEN (never blank possibly-visible text, #3593 r1). JSX evaluates
// attributes in order (last wins): only a spread AFTER the last literal
// `open` can override it; a spread with no literal `open` at all is
// unprovable likewise.
// An ATTRIBUTE spread is a `{...` opening at the TOP level of the attrs
// string — a spread nested inside an ordinary attribute's expression
// (`data-config={JSON.stringify({...defaults})}`) sets nothing on the
// element (#3595 r1). Quote-aware, brace-depth-tracked walk from `from`.
function hasAttrSpreadAfter(attrs, from = 0) {
  // Lexer-aware (astro hasJsxSpread parity — Codex #3646 r25): an allowed
  // expression containing a regex brace ({/\{/.test(x)}) must not derail
  // the walk past a real spread; comment trivia before the ellipsis is
  // still a spread; unbalanced input fails closed.
  const s = String(attrs || '').slice(Math.max(0, from));
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === '"' || c === "'" || c === '`') { i += 1; while (i < s.length && s[i] !== c) { if (s[i] === '\\') i += 1; i += 1; } continue; }
    if (c !== '{') continue;
    const attrPos = i === 0 || /\s/.test(s[i - 1]);
    if (attrPos && /^\{(?:\s|\/\*[\s\S]*?\*\/)*\.\.\./.test(s.slice(i))) return true;
    const e = closeOfExpressionAt(s, i);
    if (e < 0) return true;
    i = e;
  }
  return false;
}
function hasTrueOpenAttr(attrs) {
  const a = String(attrs || '');
  // Attribute NAMES are located on a masked copy — `open` inside a quoted
  // value (`title="Click to open"`) or an expression is not an attribute
  // (#3593 r2); values are then read from the ORIGINAL at the same offsets.
  const masked = maskAttrRegions(a);
  // `open` either carries `=` (value follows — any delimiter) or the
  // attribute ends at whitespace / `>` / `/`.
  const re = /(?:^|\s)open(\s*=\s*|(?=[\s>/]|$))/gi;
  let m = null;
  let last = null;
  while ((m = re.exec(masked)) !== null) last = m;
  if (!last) return hasAttrSpreadAfter(a, 0); // no literal `open`: an attribute spread may add one
  const valueStart = /=/.test(last[1] || '') ? last.index + last[0].length : -1;
  const value = valueStart >= 0 ? attrValueAt(a, valueStart) : undefined;
  const afterEnd = valueStart >= 0 ? valueStart + (value ? value.length : 0) : last.index + last[0].length;
  if (hasAttrSpreadAfter(a, afterEnd)) return true; // later attribute spread may override
  if (value === undefined) return true; // bare `open`
  return !FALSY_EXPR_RE.test(stripJsTrivia(value).trim());
}

// `hidden` follows ASTRO attribute-rendering semantics (astro
// hiddenAttrRendersHidden parity, Codex #3646 r36): only an expression
// that is exactly false/null/undefined omits the attribute; any literal
// (even ""), bare, or other expression renders it PRESENT and hides.
// Last wins (JSX). Names are located on the masked copy so `hidden`
// inside a quoted value is not an attribute.
function hiddenAttrRendersHidden(attrs) {
  const a = String(attrs || '');
  const masked = maskAttrRegions(a);
  const re = /(?:^|\s)hidden(\s*=\s*|(?=[\s>/]|$))/gi;
  let m = null; let last = null;
  while ((m = re.exec(masked)) !== null) last = m;
  if (!last) return false;
  const valueStart = /=/.test(last[1] || '') ? last.index + last[0].length : -1;
  const value = valueStart >= 0 ? attrValueAt(a, valueStart) : undefined;
  if (value === undefined) return true; // bare `hidden`
  return !/^\{\s*(?:false|null|undefined)\s*\}$/.test(stripJsTrivia(value).trim());
}
// Comment trivia inside a static boolean expression ({false /* note */})
// is not part of the value (astro parity, Codex #508 r8).
function stripJsTrivia(expr) {
  return String(expr || '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*\n/g, ' ');
}

function opensDefinitelyHidden(tag) {
  if (HIDDEN_TAGS.has(tag.name)) return true;
  const a = tag.attrs || '';
  if ((tag.name === 'dialog' || tag.name === 'details') && !hasTrueOpenAttr(a)) return true;
  if (hiddenAttrRendersHidden(a)) return true;
  const ariaM = /aria-hidden\s*=\s*(\{[^}]*\}|"[^"]*"|'[^']*'|[^\s>]+)/i.exec(a);
  if (ariaM) {
    const v = ariaM[1].replace(/^[{"']|["'}]$/g, '').trim().toLowerCase();
    if (v !== 'false') return true;
  }
  return hiddenStyleValue(a);
}

// The hidden-style test is bounded to the PARSED value of the LAST style
// attribute (JSX: last wins) and the keywords are token-bounded — a
// `title="display:none example"` or `display: 'nonetheless'` is not hidden
// (#3593 r1). String and literal-expression values both count; the value
// may quote the keyword (style={{ display: 'none' }}, GH r30).
function hiddenStyleValue(attrs) {
  const a = String(attrs || '');
  // The style ATTRIBUTE is located on the masked copy — a `style=` inside
  // another attribute's quoted value is not an attribute (#3593 r2).
  const masked = maskAttrRegions(a);
  const re = /(?:^|\s)style\s*=\s*/gi;
  let m = null;
  let last = null;
  while ((m = re.exec(masked)) !== null) last = m;
  if (!last) return false;
  const valueStart = last.index + last[0].length;
  const rawValue = attrValueAt(a, valueStart);
  // An ATTRIBUTE spread after the literal style may override it
  // (props.style = display:'block') — hidden is then unprovable and the
  // certainty walker keeps the content (#3593 r2); a spread nested inside
  // another attribute's expression does not (#3595 r1).
  if (hasAttrSpreadAfter(a, valueStart + rawValue.length)) return false;
  const ch = rawValue[0];
  const val = (ch === '"' || ch === "'" || ch === '`' || ch === '{') ? rawValue.slice(1, -1) : rawValue;
  // CSS applies the LAST declaration of a property (astro parity, Codex
  // #508 r6): "display:none; display:inline" is visible.
  // A declaration inside a CSS comment is not a declaration (Codex #508 r8).
  const live = val.replace(/\/\*[\s\S]*?\*\//g, ' ');
  return lastStyleValue(live, 'display') === 'none' || lastStyleValue(live, 'visibility') === 'hidden';
}
// Final value of a CSS property in a style string or JSX style-object
// spelling (token-bounded; the value may be quoted).
function lastStyleValue(val, prop) {
  const re = new RegExp(`(?:^|[^a-z0-9_-])${prop}\\s*['"]?\\s*:\\s*['"\`]?\\s*([a-z-]+)`, 'gi');
  let m; let last = null;
  while ((m = re.exec(val)) !== null) last = m[1].toLowerCase();
  return last;
}

function opensHiddenContent(tag) {
  if (HIDDEN_TAGS.has(tag.name)) return true;
  const a = tag.attrs || '';
  if ((tag.name === 'dialog' || tag.name === 'details') && !hasTrueOpenAttr(a)) return true;
  if (/(?:^|\s)hidden(?=[\s=>/]|$)/i.test(a)) return true;
  // aria-hidden in ANY form except a literal false.
  const ariaM = /aria-hidden\s*=\s*(\{[^}]*\}|"[^"]*"|'[^']*'|[^\s>]+)/i.exec(a);
  if (ariaM) {
    const v = ariaM[1].replace(/^[{"']|["'}]$/g, '').trim().toLowerCase();
    if (v !== 'false') return true;
  }
  // ANY styling or class makes visibility unprovable from source. Enumerating
  // hidden CSS is a losing game — display:none, visibility:hidden, opacity:0,
  // clip, font-size:0, transparent color, a `.hidden` utility class — so for
  // ATTRIBUTION ELIGIBILITY the rule is inverted: only unstyled, unclassed
  // markup counts as proven-visible (Codex r9 P0 ×4). The cost is a lost
  // EXEMPTION on styled attribution, which parks the draft for review — the
  // safe direction. Detection is unaffected.
  if (/(?:^|\s)(?:style|class|className)\s*=/i.test(a)) return true;
  return false;
}

// HTML void elements: never open a child, never carry a close tag.
const VOID_TAG_NAMES = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

// NESTING-AWARE: a regex stopping at the first </span> left the tail of a
// hidden block visible (Codex r9 P0). Walk to the MATCHING close tag.
function blankHiddenContent(str) {
  return blankContentWhere(str, opensHiddenContent);
}
// Same walk with the CERTAINTY-only predicate: text a browser definitely
// never shows (`hidden`, aria-hidden, display:none / visibility:hidden,
// natively hidden containers). Used where the caller must judge the text
// as SEEN — a CTA anchor's visible wording — without discarding merely
// styled copy.
// `scanText` (optional, same length): the view tags are LOCATED on —
// expression string literals blanked so {'<div hidden>'} never opens a
// phantom container — while attrs are read from `str` at the same
// offsets, so open={false}/hidden={false} keep their values (astro
// blankBalancedElements parity, Codex #3646 r36).
function blankDefinitelyHiddenContent(str, scanText = null) {
  return blankContentWhere(str, opensDefinitelyHidden, { keepSummary: true, scanText });
}
// `keepSummary`: a closed <details> hides its body, but its <summary> is
// what the reader sees — the certainty walker keeps the first summary's
// content visible (the attribution walker stays conservative).
function blankContentWhere(str, opens, { keepSummary = false, scanText = null } = {}) {
  const text = String(str || '');
  const out = text.split('');
  const scan = scanText === null ? text : String(scanText);
  const tags = [...eachTag(scan)].map((t) => (scan === text ? t : { ...t, attrs: text.slice(t.start + 1 + (t.isClose ? 1 : 0) + t.name.length, t.end) }));
  // Pass 1 — every hidden container's range.
  const ranges = [];
  for (let t = 0; t < tags.length; t += 1) {
    const tag = tags[t];
    if (tag.isClose || tag.selfClosing || !opens(tag)) continue;
    let depth = 1;
    let endIdx = -1;
    let endTagIdx = -1;
    for (let u = t + 1; u < tags.length; u += 1) {
      const other = tags[u];
      if (other.name !== tag.name || other.selfClosing) continue;
      if (other.isClose) { depth -= 1; if (depth === 0) { endIdx = other.end; endTagIdx = u; break; } }
      else depth += 1;
    }
    // Never closed → blank to end: unterminated hidden content cannot be
    // proven visible either.
    ranges.push({ t, tag, start: tag.start, stop: endIdx === -1 ? text.length - 1 : endIdx, endTagIdx });
  }
  for (const r of ranges) for (let k = r.start; k <= r.stop; k += 1) if (out[k] !== '\n') out[k] = ' ';
  // Pass 2 — a closed <details>'s <summary> is visible ONLY when the
  // <details> itself is not inside another hidden container.
  if (keepSummary) {
    for (const r of ranges) {
      if (r.tag.name !== 'details') continue;
      const insideOther = ranges.some((o) => o !== r && o.start <= r.start && r.stop <= o.stop);
      if (insideOther) continue;
      // …and only the FIRST <summary> that is a DIRECT child of the
      // <details> is the disclosure widget (HTML: "the first summary element
      // child"); a summary nested deeper (`<details><div><summary>…`) stays
      // inside the collapsed body (GH r24). Direct = no unclosed element
      // between the <details> open tag and the summary's open tag; void
      // elements never open a child.
      const last = r.endTagIdx === -1 ? tags.length : r.endTagIdx;
      let open = null;
      let childDepth = 0;
      for (let u = r.t + 1; u < last; u += 1) {
        const x = tags[u];
        if (x.selfClosing || VOID_TAG_NAMES.has(x.name)) continue;
        if (x.isClose) { childDepth = Math.max(0, childDepth - 1); continue; }
        if (childDepth === 0 && x.name === 'summary') { open = x; break; }
        childDepth += 1;
      }
      const close = open ? tags.slice(tags.indexOf(open) + 1, last).find((x) => x.name === 'summary' && x.isClose) : null;
      if (!open || !close) continue;
      // Restore the summary's own text only — a hidden container NESTED in
      // the summary (`<summary><span hidden>…`) keeps its pass-one blanks
      // (hook P1: the whole span copied back resurrected it).
      const nested = ranges.filter((o) => o !== r && o.start > open.end && o.stop < close.start);
      for (let k = open.end + 1; k < close.start; k += 1) {
        if (nested.some((o) => o.start <= k && k <= o.stop)) continue;
        out[k] = text[k];
      }
    }
  }
  return out.join('');
}

function blankTags(s) {
  const text = String(s || '');
  const out = text.split('');
  for (const tag of eachTag(text)) {
    const isBlock = BLOCK_TAG_RE.test(text.slice(tag.start, tag.end + 1));
    for (let k = tag.start; k <= tag.end; k += 1) if (out[k] !== '\n') out[k] = ' ';
    // A BLOCK-level tag is a rendered boundary; a newline keeps the blanking
    // length-preserving while still splitting the sentence (Codex r8).
    if (isBlock && out[tag.start] !== '\n') out[tag.start] = '\n';
  }
  return out.join('');
}

// MDX EXPRESSION containers render conditionally and their value cannot be
// proven statically, so `{show && "Orkin charges a"}` never counts as
// visible attribution (Codex r9 P0). Quote-aware and balanced.
function blankExpressions(str) {
  const text = String(str || '');
  const out = text.split('');
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let j = i;
    for (; j < text.length; j += 1) {
      const ch = text[j];
      if (ch === '"' || ch === "'" || ch === '`') {
        const quote = ch;
        j += 1;
        while (j < text.length && text[j] !== quote) j += text[j] === '\\' ? 2 : 1;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) break; }
    }
    if (j >= text.length) break; // unbalanced — leave the rest alone
    for (let k = i; k <= j; k += 1) if (out[k] !== '\n') out[k] = ' ';
    i = j;
  }
  return out.join('');
}

// A Markdown link's DESTINATION is not rendered text — readers see only the
// anchor. Leaving the URL in place let an invisible "…/Orkin" supply the
// attribution for a visible local price (Codex r9 P0). Blank the brackets and
// the destination, keep the anchor where it is, length-preservingly.
// A Markdown link's DESTINATION is not rendered text — readers see only the
// anchor. Leaving the URL in place let an invisible ".../Orkin" attribute a
// visible local price (Codex r9 P0). A regex could not do this: labels nest
// brackets and destinations carry balanced parens, and a partial match left
// the tail of the URL behind as attributable text. This is a balanced,
// escape-aware scanner; anything malformed blanks WHOLE so no fragment of it
// can attribute.
// REFERENCE links render only their label: "[Local plan][1]" plus a
// "[1]: https://…/Orkin" definition showed readers a local price while the
// invisible definition supplied the attribution (Codex r10). Blank the
// definition lines, the "[ref]" tails and inline link TITLES
// ("[a](/x \"title\")" — the title is never rendered text); labels and
// destinations stay where they are. Length-preserving. Also the body-image
// scanner's non-rendered-link pass (astro-publisher).
// A CommonMark thematic break (`***`, `---`, `___`, spaced variants such as
// `- - -`), judged on a quote-stripped line. It interrupts a paragraph and a
// list item in the rendered scanner below, and the body-image scanner treats
// it as a section divider that is never prose. ONE classification — every
// scanner that asks "is this a break?" asks here.
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
function isThematicBreak(line) {
  return THEMATIC_BREAK_RE.test(String(line || ''));
}
// A block that INTERRUPTS a paragraph / list item without a blank line: an
// ATX heading or a thematic break.
const INTERRUPTING_BLOCK_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
function isInterruptingBlock(line) {
  return INTERRUPTING_BLOCK_RE.test(line) || isThematicBreak(line);
}

// Link reference definitions (`[label]: /dest "title"`) → Map(normalized
// label → destination). CommonMark label matching: case-folded, interior
// whitespace collapsed; the FIRST definition of a label wins. The
// destination may sit on the NEXT line (`[label]:` then `  /dest` — one
// line ending is allowed between label and destination). Callers pass the
// code/comment-stripped text (a definition inside a fence is code).
// Labels honour backslash escapes (`[body\]shot]`); matching keeps the raw
// escaped text on both sides (CommonMark does not unescape labels).
// A definition may be the FIRST thing in a list item (`- [pic]: /x.webp`,
// `1. [pic]: /x.webp`): the marker (1–4 spaces after it — five or more
// make the rest indented code) is captured so the block-start rule can
// treat the line as a new container (GH r24).
const REF_DEFINITION_LABEL_RE = /^[ \t]*(?:((?:[-*+]|\d{1,9}[.)]))[ \t]{1,4})?\[((?:[^\]\\\n]|\\.)+)\]:[ \t]*/;
// The WHOLE remainder must be a destination plus an optional quoted or
// parenthesized title — trailing junk (`/dest.webp trailing-junk`) makes the
// line an ordinary paragraph in CommonMark, so its label defines nothing and
// `![alt][label]` renders as literal text, not a picture.
const LINK_DESTINATION_RE = /^\s*(?:<([^<>\n]*)>|(\S+))(?:\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?\s*$/;
// ONE destination grammar for reference definitions and inline links/images:
// the text after `[label]:` or inside `(...)` must be a destination plus an
// optional quoted/parenthesized title and nothing else. Returns the
// destination, or null when the text is not a valid destination (it then
// renders as literal text).
// `allowEmpty`: an inline image/link may have an EMPTY destination
// (`![alt]()`, `![alt](<>)`) — CommonMark still renders it (with an empty
// src), so the caller gets '' to reject; a reference definition needs a
// real destination, so it gets null.
// A bare destination must keep its parentheses BALANCED (an unmatched raw
// `(` or `)` makes the construct literal text — CommonMark 6.6), escapes
// honoured; backslash escapes of ASCII punctuation are then interpreted in
// either form, so `/body-\(detail\).webp` validates `/body-(detail).webp`.
function balancedBareDestination(dest) {
  let depth = 0;
  for (let k = 0; k < dest.length; k += 1) {
    const ch = dest[k];
    if (ch === '\\') { k += 1; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') { depth -= 1; if (depth < 0) return false; }
  }
  return depth === 0;
}
function unescapePunctuation(text) {
  return String(text || '').replace(/\\([!-/:-@[-`{-~])/g, '$1');
}
function parseLinkDestination(text, { allowEmpty = false } = {}) {
  const str = String(text || '');
  if (str.trim() === '' || /^\s*<>\s*$/.test(str)) return allowEmpty ? '' : null;
  const m = str.match(LINK_DESTINATION_RE);
  if (!m) return null;
  if (m[2] !== undefined && !balancedBareDestination(m[2])) return null;
  const dest = unescapePunctuation((m[1] !== undefined ? m[1] : m[2]).trim());
  return dest || (allowEmpty ? '' : null);
}
const LINK_TITLE_ONLY_RE = /^\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))\s*$/;
const DESTINATION_ONLY_RE = /^\s*(?:<[^<>\n]*>|\S+)\s*$/;
// Backslash escapes of ASCII punctuation are interpreted before the label
// is compared (`[shot\!]` matches `[shot!]`), then case fold + whitespace
// collapse.
// CommonMark caps a link label at 999 characters INSIDE the brackets (raw,
// before unescaping) — an overlong label defines nothing and its reference
// stays literal text (GH r26).
const REFERENCE_LABEL_MAX = 999;
function normalizeReferenceLabel(label) {
  const raw = String(label || '');
  if (raw.length > REFERENCE_LABEL_MAX) return '';
  return raw.replace(/\\([!-/:-@[-`{-~])/g, '$1').trim().replace(/\s+/g, ' ').toLowerCase();
}
// A link reference definition cannot INTERRUPT a paragraph (CommonMark
// 4.7): it is recognised only at a block start — the first line, after a
// blank line, after an ATX heading / thematic break, or directly after
// another accepted definition. `Intro\n[pic]: /x.webp` is paragraph text.
// `depths` / `inList` (per line, from blankNonRenderedMarkdownWithDepths):
// a container transition — entering/leaving a blockquote or a list item —
// starts a new block too (`Intro\n> [pic]: /x.webp` defines `pic`).
// `marker`: the line carries its own list-item marker (`- [pic]: /x`), so
// it opens a NEW list item — a new block even between two adjacent items
// that share depth and list membership (`- Intro` then `- [pic]: /x`,
// GH r24). A bullet or a `1.` item may interrupt the paragraph before it;
// an ordered item starting at any other number may not (CommonMark 5.2),
// and is then paragraph text.
function definitionMayStartAt(lines, i, lastDefinitionEnd, { depths = null, inList = null, marker = null } = {}) {
  if (i === 0 || lastDefinitionEnd === i - 1) return true;
  const prev = lines[i - 1];
  if (prev.trim() === '' || isInterruptingBlock(prev)) return true;
  // A completed Setext heading ends its block: `Heading\n===\n[pic]: /x`
  // starts a definition (GH r29). The `=` line is an underline only when a
  // paragraph line precedes it — otherwise it is itself paragraph text and
  // the next line merely continues it. (`---` already counts as a break.)
  if (/^ {0,3}=+[ \t]*$/.test(prev) && i >= 2 && lines[i - 2].trim() !== '' && !isInterruptingBlock(lines[i - 2])) return true;
  if (depths && (depths[i] || 0) !== (depths[i - 1] || 0)) return true;
  if (marker) return !/^\d/.test(marker) || parseInt(marker, 10) === 1;
  if (inList && !!inList[i] !== !!inList[i - 1]) return true;
  return false;
}
function markdownReferenceDefinitions(str, { depths = null, inList = null } = {}) {
  const defs = new Map();
  const lines = String(str || '').split('\n');
  let lastDefinitionEnd = -2;
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(REF_DEFINITION_LABEL_RE);
    if (!m) continue;
    // Overlong label ⇒ not a definition; the line is paragraph text (it must
    // neither define nor be blanked, and must not chain lastDefinitionEnd).
    if (m[2].length > REFERENCE_LABEL_MAX) continue;
    if (!definitionMayStartAt(lines, i, lastDefinitionEnd, { depths, inList, marker: m[1] || null })) continue;
    let rest = lines[i].slice(m[0].length);
    if (rest.trim() === '') {
      // Continuation line: consumed ONLY when it is a valid destination —
      // otherwise it is left for the loop (it may be the next definition).
      const next = String(lines[i + 1] || '');
      if (!parseLinkDestination(next.trim())) continue;
      rest = next.trim();
      i += 1;
    }
    const dest = parseLinkDestination(rest);
    if (!dest) continue;
    lastDefinitionEnd = i;
    // A title-only line after a destination-only line belongs to the
    // definition too (the blanker consumes it likewise).
    if (DESTINATION_ONLY_RE.test(rest) && lines[i + 1] !== undefined && LINK_TITLE_ONLY_RE.test(lines[i + 1])) { i += 1; lastDefinitionEnd = i; }
    const label = normalizeReferenceLabel(m[2]);
    if (!label || defs.has(label)) continue;
    defs.set(label, dest);
  }
  return defs;
}

// `keepReferenceTails`: leave `][label]` reference tails in place — the
// balanced scanner below then decides per occurrence (an IMAGE reference
// is kept under keepImages; a link reference is still blanked).
// Blank exactly the reference definitions the strict parser recognizes
// (same walk as markdownReferenceDefinitions): a `[label]:` line whose
// remainder — or whose continuation line — is a valid destination. A
// reference-looking prefix followed by anything else is paragraph text and
// stays (an image on that line still renders and must still be seen).
function blankReferenceDefinitions(str, { depths = null, inList = null } = {}) {
  const lines = String(str || '').split('\n');
  let lastDefinitionEnd = -2;
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(REF_DEFINITION_LABEL_RE);
    if (!m) continue;
    // Overlong label ⇒ not a definition; the line is paragraph text (it must
    // neither define nor be blanked, and must not chain lastDefinitionEnd).
    if (m[2].length > REFERENCE_LABEL_MAX) continue;
    if (!definitionMayStartAt(lines, i, lastDefinitionEnd, { depths, inList, marker: m[1] || null })) continue;
    const rest = lines[i].slice(m[0].length);
    let destLine = -1;
    let destText = '';
    if (rest.trim() !== '') {
      if (parseLinkDestination(rest)) { lines[i] = blankSpan(lines[i]); destLine = i; destText = rest; }
    } else {
      const next = lines[i + 1];
      if (next !== undefined && next.trim() !== '' && parseLinkDestination(next)) {
        lines[i] = blankSpan(lines[i]);
        lines[i + 1] = blankSpan(next);
        destLine = i + 1;
        destText = next;
      }
    }
    if (destLine < 0) continue;
    // A title may follow on the NEXT line after a destination-only line
    // (`[pic]: /x.webp` then `"title"`): CommonMark consumes it with the
    // definition, so it is not rendered text.
    const title = lines[destLine + 1];
    if (DESTINATION_ONLY_RE.test(destText) && title !== undefined && LINK_TITLE_ONLY_RE.test(title)) {
      lines[destLine + 1] = blankSpan(title);
      i = destLine + 1;
    } else {
      i = destLine;
    }
    lastDefinitionEnd = i;
  }
  return lines.join('\n');
}
function blankLinkDefinitionsAndTitles(str, { keepReferenceTails = false, depths = null, inList = null } = {}) {
  const defsBlanked = blankReferenceDefinitions(str, { depths, inList });
  return (keepReferenceTails ? defsBlanked : defsBlanked.replace(/\]\s*\[[^\]\n]*\]/g, blankSpan))
    .replace(/(\]\((?:[^()\s]|\([^()\s]*\))*)(\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))(\s*\))/g, (m, dest, title, close) => dest + blankSpan(title) + close);
}

// `keepImages`: leave image syntax in place (the body-image scanner needs
// the images themselves) while still blanking every LINK destination — an
// image nested inside a link destination renders nothing and is blanked
// with it; an image inside a link LABEL renders and stays.
// Reference-style images (`![alt][label]`, `![alt][]`, `![alt]`) RENDER a
// picture exactly like an inline image, so under keepImages their reference
// tails are kept for the image scanner to resolve against the body's
// definitions (markdownReferenceDefinitions); reference-style LINKS are
// blanked to their label either way.
// Number of consecutive backslashes immediately before `idx` — odd = the
// character at `idx` is escaped (Markdown escape parity).
function backslashRunBefore(text, idx) {
  let n = 0;
  for (let k = idx - 1; k >= 0 && text[k] === '\\'; k -= 1) n += 1;
  return n;
}

// THE balanced Markdown link/image scanner. Yields one span per `[label]`
// whose label closes: `isImage` (an unescaped `!` precedes the label),
// `labelStart`/`labelEnd` (the brackets), and `kind`:
//   'inline'    — `](dest)` with balanced parentheses: destStart..destEnd
//                 is the text inside the parentheses;
//   'reference' — `][label]` tail: refStart..refEnd is the text inside;
//   'malformed' — `](` never closes: `end` is where scanning stopped;
//   'none'      — a bare `[label]` (shortcut reference or plain brackets).
// Labels may nest brackets (`[Technician [close-up]]`) and escape them
// (`\]`); a label or destination stops at a paragraph end. An escaped
// opening bracket (`\[x](y)`) is still scanned as a link — the citation
// rules rely on that (an escaped link is literal text, so blanking its
// destination errs toward "uncited", the safe direction); only the `!`
// image marker honours escape parity. Every consumer that needs to know
// where a link or image is asks here — the blanker below and the
// body-image scanner alike.
function* eachMarkdownLink(text) {
  const str = String(text || '');
  // A LINK label may legally contain an image (`[![alt](/x.webp)](/url)`),
  // so a link span is not skipped over: scanning continues inside its
  // label, and only its `](destination)` / `][label]` tail is jumped.
  const tailSkips = [];
  for (let i = 0; i < str.length; i += 1) {
    const skip = tailSkips.find((t) => t.from === i);
    if (skip) { i = skip.to; continue; }
    if (str[i] !== '[') continue;
    const isImage = i > 0 && str[i - 1] === '!' && backslashRunBefore(str, i - 1) % 2 === 0;
    let depth = 0;
    let j = i;
    for (; j < str.length; j += 1) {
      const ch = str[j];
      if (ch === '\\') { j += 1; continue; }
      if (ch === '[') depth += 1;
      else if (ch === ']') { depth -= 1; if (depth === 0) break; }
      else if (ch === '\n' && str[j + 1] === '\n') break; // paragraph end
    }
    if (j >= str.length || str[j] !== ']') continue;
    const span = { isImage, start: isImage ? i - 1 : i, labelStart: i, labelEnd: j, kind: 'none', end: j };
    if (str[j + 1] === '[') {
      // Reference tail: escape-aware (`[body\]shot]`), no unescaped `[`,
      // single line — otherwise the tail is not a label and the span stays
      // a bare `[label]`.
      let tailEnd = -1;
      for (let k = j + 2; k < str.length; k += 1) {
        const ch = str[k];
        if (ch === '\\') { k += 1; continue; }
        if (ch === ']') { tailEnd = k; break; }
        if (ch === '[' || ch === '\n') break;
      }
      if (tailEnd >= 0) {
        span.kind = 'reference'; span.refStart = j + 2; span.refEnd = tailEnd - 1; span.end = tailEnd;
      }
    } else if (str[j + 1] === '(') {
      let k = j + 1;
      let pdepth = 0;
      for (; k < str.length; k += 1) {
        const ch = str[k];
        if (ch === '\\') { k += 1; continue; }
        if (ch === '(') pdepth += 1;
        else if (ch === ')') { pdepth -= 1; if (pdepth === 0) break; }
        else if (ch === '\n' && str[k + 1] === '\n') break;
      }
      if (k >= str.length || str[k] !== ')') { span.kind = 'malformed'; span.end = Math.min(k, str.length - 1); }
      else { span.kind = 'inline'; span.destStart = j + 2; span.destEnd = k - 1; span.end = k; }
    }
    yield span;
    // A bare `[label]` is not consumed: a link nested inside it (`[a [b](x)]`)
    // is still found by the continuing scan. An IMAGE span is consumed whole
    // (its alt renders as text, never as pictures); a LINK span's label is
    // scanned for nested images, only its tail is skipped.
    if (span.kind === 'none') continue;
    if (span.isImage) i = span.end;
    else tailSkips.push({ from: span.labelEnd, to: span.end });
  }
}

function blankMarkdownLinkDestinations(str, { keepImages = false, depths = null, inList = null } = {}) {
  const text = blankLinkDefinitionsAndTitles(str, { keepReferenceTails: keepImages, depths, inList });
  const out = text.split('');
  const blank = (from, to) => { for (let k = from; k <= to && k < text.length; k += 1) if (out[k] !== '\n') out[k] = ' '; };
  for (const span of eachMarkdownLink(text)) {
    const { isImage, labelStart, labelEnd, end } = span;
    if (span.kind === 'reference') {
      // Reference tail `[label]` (only reachable with keepReferenceTails).
      if (!(isImage && keepImages)) {
        blank(labelStart, labelStart);       // "["
        blank(labelEnd, end);                // "][label]"
      }
    } else if (span.kind === 'malformed') {
      // Malformed: blank everything we scanned so no fragment attributes.
      blank(isImage ? labelStart - 1 : labelStart, end);
    } else if (span.kind === 'inline') {
      if (isImage) {
        if (!keepImages) blank(labelStart - 1, end); // an image renders no text at all
      } else {
        blank(labelStart, labelStart);       // "["
        blank(labelEnd, end);                // "](destination)"
      }
    }
  }
  return out.join('');
}

function blankToRenderedText(s) {
  return blankExpressions(blankMarkdownLinkDestinations(blankTags(blankHiddenContent(blankComments(s)))));
}

// Any markup in the amount's paragraph disqualifies the prose exemption.
// Blunt by design: "<" opens a tag or comment, "{" an MDX expression, "&"
// an entity. Over-matching costs an exemption; under-matching publishes a
// first-party price.
function paragraphHasMarkup(text, index) {
  const s = String(text || '');
  const start = (() => { const i = s.lastIndexOf('\n\n', index); return i === -1 ? 0 : i + 2; })();
  const rawEnd = s.indexOf('\n\n', index);
  const paragraph = s.slice(start, rawEnd === -1 ? s.length : rawEnd);
  // Deletion markup is not an affirmative statement: "~~Other companies
  // charge~~ $89 per visit" leaves the price as the operative claim (Codex).
  // The semantic ELEMENTS say the same thing and carry no attributes, so the
  // attribute-free allowance below would otherwise wave them through.
  if (/~~/.test(paragraph)) return true;
  if (/<\s*(?:del|s|strike)\b/i.test(paragraph)) return true;
  if (/\{|&[#A-Za-z]|<!/.test(paragraph)) return true; // expression, entity, comment
  // A tag with NO attributes cannot hide anything — it carries no hidden,
  // style, class or aria-hidden — so plain wrappers like <p> and <strong>
  // still allow the exemption. ANY attribute makes visibility unprovable
  // and disqualifies the paragraph.
  for (const tag of eachTag(paragraph)) {
    if ((tag.attrs || '').replace(/\/\s*$/, '').trim()) return true;
  }
  return false;
}

// True when the amount sits on a Markdown table row. Deliberately blunt: a
// pipe anywhere on the line disqualifies the line from the PROSE exemption.
// Over-matching only costs an exemption (the draft parks); under-matching
// would publish a first-party price.
function isMarkdownTableRow(text, index) {
  const s = String(text || '');
  const start = s.lastIndexOf('\n', index - 1) + 1;
  let end = s.indexOf('\n', index);
  if (end === -1) end = s.length;
  return s.slice(start, end).includes('|');
}

// …and the same for HTML/JSX table markup, which carries no pipes:
// "<table><tr><td>Orkin charges a $199 fee.</td></tr></table>" is a table,
// and the ruling is that EVERY table price fails closed. Walks the tag
// stream and reports whether a table element is still open at the amount.
const TABLE_TAGS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'comparisontable']);
function isInsideTableMarkup(text, index) {
  let depth = 0;
  // Comment-blanked: a comment containing "</td></tr></table>" is not a set
  // of real closures, and counting it dropped the depth to zero while the
  // browser kept the price inside the table (Codex).
  for (const tag of eachTag(blankComments(String(text || '')))) {
    // Inside a table tag's OWN span — the props of a self-closing
    // <ComparisonTable … /> hold its cells, so an amount there is in a table
    // even though no element is open around it (Codex).
    if (TABLE_TAGS.has(tag.name) && index >= tag.start && index <= tag.end) return true;
    if (tag.start >= index) break;
    if (!TABLE_TAGS.has(tag.name) || tag.selfClosing) continue;
    if (tag.isClose) depth = Math.max(0, depth - 1);
    else depth += 1;
  }
  return depth > 0;
}

/**
 * findHardcodedPrice(text) → the offending price string, or null. Applies the
 * calculator/quote-framing and regulatory-fine exemptions, so callers share
 * ONE price policy. Exported for seo-completion-gate (its previous private
 * copy had drifted: no comma support, no regulatory exemption).
 */
function findHardcodedPrice(text, { thirdPartyCitations = false, forbidAllPrices = false, evidenceUrls = [], boundSourceUrls = [] } = {}) {
  const s = String(text || '');
  // Attribution is decided against what READERS SEE. Comments and tag
  // attributes are stripped at render, so "{/* other companies charge */} $89
  // per visit" and `<span class="other companies charge">$89 …</span>` both
  // showed the customer a bare first-party price while the guardrail read an
  // exemption (Codex r6/r7). Detection still runs on the original text — a
  // price hidden in markup stays flagged (conservative in both directions).
  const proseText = blankToRenderedText(s);
  const priceRe = new RegExp(PRICE_RE_SRC, 'gi');
  let match;
  while ((match = priceRe.exec(s)) !== null) {
    const window = s.slice(Math.max(0, match.index - 80), Math.min(s.length, match.index + 120));
    // Allowed when the surrounding copy points at the calculator / quote / a
    // "varies" framing rather than asserting a hard price.
    // A brief-level BAN outranks every exemption below. B2/D1 say "NO
    // TruGreen dollar amounts ANYWHERE in the post", and the seeder's own
    // global instruction tells writers to add "though pricing varies by
    // contract" — which landed exactly on this generic-framing exemption and
    // made the ban a no-op (Codex). Nothing is exempt under a ban.
    if (forbidAllPrices) return match[0].trim();
    // Allowed when the surrounding copy points at the calculator / quote / a
    // "varies" framing rather than asserting a hard price. NOT on an
    // intercept draft: those are exactly the posts that quote competitor
    // figures, so every amount there must pass the attribution test below —
    // framing words alone must not wave a first-party price through (Codex).
    if (!thirdPartyCitations
      && /\b(calculator|estimate|quote|pricing varies|depends|range)\b/i.test(window)) continue;
    // Regulatory fines are not Waves service pricing. Allow ordinance/citation
    // contexts while still blocking customer-facing service price claims.
    if (isRegulatoryPenaltyAmount(match[0].trim(), window)) continue;
    // A price ATTRIBUTED to a named competitor is reporting, not our price
    // list (owner ruling 2026-08-01) — "cancel your pest control contract"
    // posts have to name the other company's cancellation fee to be useful.
    // It is stated PLAINLY: no citation link and no as-of / verified label
    // (owner ruling 2026-09-28: "list them, we don't have to link to their
    // site, or say verified or not verified"). That ruling retired the old
    // in-post source-and-date requirement; a blog post never links a
    // competitor's site at all (competitor-links.js). The source still has
    // to exist: it moved to the draft's unpublished evidence channel
    // (competitorPriceEvidenced — Codex r9 on #5191).
    //
    // PROSE ONLY. A table-cell exemption was built and then REMOVED (owner
    // ruling 2026-08-01, second): deciding ownership inside Markdown/JSX
    // tables meant re-implementing a renderer here, and ~20 review rounds
    // each found another construct that could launder a first-party price
    // through it (entities, emphasis, inline tags, comments, reference
    // links, hidden/styled/computed-visibility markup, spoofed props,
    // code-span pipes). A price in a table now fails closed exactly as it
    // does on main. The cost is small: a named-competitor post routes to
    // human review anyway while GATE_NAMED_COMPETITOR_COMPARISON is off, so
    // the table path was buying a parked draft a second look it already got.
    // Scoped to the amount's OWN SENTENCE, not the surrounding window: a
    // competitor named in a neighbouring sentence must never launder our
    // price ("Orkin is expensive. Quarterly pest control is $129.").
    // OPERATOR-PROVENANCE ONLY: mined drafts compose from untrusted
    // SERP/PAA text, and an
    // injected "other companies charge $X" attribution must not publish an
    // arbitrary price — the exemption exists for operator-directed
    // competitor-intercept briefs, so only they get it.
    // match.index sits on the captured LEADING character (possibly a
    // newline/quote) — the token index must point at the amount itself or
    // a boundary at that exact position is skipped by the >= scan
    // ("## Other companies charge\n$89 …" read as one sentence, Codex r4).
    const tokenIndex = match.index + (match[1] ? match[1].length : 0);
    // PROSE ONLY, enforced here: a pipe on the amount's line means a Markdown
    // table row, and the prose scanner would otherwise read the cell
    // boundaries as ordinary spacing and exempt "| Aptive charges a | $199 |"
    // (Codex). JSX tables already fail closed because blankToRenderedText
    // blanks the whole <ComparisonTable …> tag out of the attribution text.
    // The exemption requires PLAIN PROSE. Any markup in the amount's
    // paragraph — a tag, an MDX expression, a comment, an entity —
    // disqualifies it outright.
    //
    // This replaces a normalization approach that tried to compute what a
    // reader sees. That direction does not terminate: every construct is
    // two bugs, one where invisible text ATTRIBUTES a price and one where
    // it SPLITS the first-party marker that should block it, and the two
    // want opposite handling. Requiring plain prose closes both at once.
    // The cost is only a lost exemption — a competitor price in a
    // marked-up paragraph parks for review, and competitor price sentences
    // are plain prose in practice.
    if (thirdPartyCitations
      && !isMarkdownTableRow(s, tokenIndex)
      && !isInsideTableMarkup(s, tokenIndex)
      && !paragraphHasMarkup(s, tokenIndex)
      && competitorPriceEvidenced(thirdPartyPriceOwners(proseText, tokenIndex, s), { evidenceUrls, boundSourceUrls })) continue;
    return match[0].trim();
  }
  return null;
}

function priceFinding(body, opts = {}) {
  const hit = findHardcodedPrice(body, opts);
  if (!hit) return null;
  // On a competitor-intercept draft the redraft has a second way out, so it
  // is spelled out: most of these are a sourced competitor figure whose
  // source was never listed.
  const competitorWay = opts.thirdPartyCitations
    ? ' A COMPETITOR\'s price may stay only in a plain-prose sentence that names the company, with the page it came from listed under "Evidence sources" in notes_for_reviewer (the company\'s own page, or a BBB/ConsumerAffairs page about it) — otherwise drop the figure.'
    : '';
  return finding('P0', 'HARDCODED_PRICE', `Body contains a hardcoded price ("${hit}") with no calculator/quote framing nearby — link to /pest-control-calculator/ instead.${competitorWay}`);
}

// The URLs in a draft's notes_for_reviewer (editorial-evidence reads them the
// same way for the review). Unreadable → none, which only withholds the
// competitor-price exemption.
function priceEvidenceUrls(draft) {
  try {
    return require('./editorial-evidence').notesEvidenceUrls(draft);
  } catch {
    return [];
  }
}

// Third-party price attribution (owner ruling 2026-08-01). A dollar figure
// is reporting — not a Waves price claim — when its sentence names WHOSE
// price it is: a curated competitor brand name / alias. Since the owner
// ruling of 2026-09-28 a competitor price carries no link and no as-of date,
// so an anonymous framing ("other companies charge…", "the industry
// average is…") would publish a figure nobody can check; it is not exempt
// (Codex r2 on #5191). The writer names the company or drops the figure.
// First-person framing anywhere in the window disqualifies it outright, so
// "we charge $199" can never ride in on a competitor mention elsewhere in
// the sentence. Waves prices stay banned everywhere — link the calculator.
// ANY first-person / Waves marker in the price's sentence disqualifies the
// exemption outright — no verb list to keep in sync (the earlier
// charge|price|fee list missed "is", "starts at", "bill", "offers"), and a
// sentence that mentions us AND a dollar figure is a Waves price claim
// regardless of phrasing: "Our quarterly service is $89, unlike Orkin."
// Brand TEMPLATE TOKENS count as first-party: spoke-shared copy never
// writes "Waves" literally, it writes {{brandName}} (pre-push Codex P0 —
// "Unlike Orkin, {{brandName}} charges $89" must stay blocked).
// "us" is CASE-SENSITIVE lowercase: "US" is the country ("In the US, Aptive
// charges…") and must not read as first-person (Codex r2 P2). Everything
// else stays caseless.
const FIRST_PARTY_CI_RE = /\b(we|we're|our|ours|i|i'm|i've|my|mine|myself|waves|waveguard)\b|\{\{\s*(?:brand|site|company)[a-zA-Z]*\s*\}\}/i;
const FIRST_PARTY_US_RE = /\bus\b/;
function hasFirstPartyMarker(sentence) {
  return FIRST_PARTY_CI_RE.test(sentence) || FIRST_PARTY_US_RE.test(sentence);
}

// Clause boundaries INSIDE a sentence: punctuation plus contrast/coordination
// conjunctions. A competitor named in a DIFFERENT clause does not own the
// amount (pre-push Codex P0 — "Orkin charges too much, but quarterly pest
// control is $129 per application").
// COORDINATING conjunctions (and/or/plus) split too: they introduce a new
// subject, and "Orkin charges too much and quarterly pest control costs
// $129" must not let the Orkin predicate own the second amount (pre-push
// Codex P0). Splitting here only ever NARROWS the exemption.
const CLAUSE_SPLIT_RE = /[,;:—–]|\b(?:but|while|whereas|however|though|although|yet|meanwhile|and|or|plus)\b/gi;

// A third party OWNS the amount only in an explicit pricing construction —
// naming them earlier in the clause is not enough ("Avoid Orkin by choosing
// quarterly pest control for $129" — pre-push Codex P0). Two shapes, both
// requiring the third party to be the SUBJECT:
//   (A) <party> …short filler… <pricing verb> … $amount
//       "Orkin charges a $199 fee", "Aptive typically charges $25"
//   (B) <party>'s <price noun> is/was/starts at … $amount
//       "Orkin's cancellation fee is $199"
// Bare copulas ("is"/"are") are NOT accepted in shape A: "Orkin is expensive
// and quarterly pest control is $129" must stay blocked.
const PRICING_VERB_RE = /^(?:charges?|charged|bills?|billed|lists?|listed|quotes?|quoted|asks?|wants?|sets?|advertises?|prices?|priced|costs?|runs?|reports?|collects?|adds?)$/i;
// WHITELIST, not a blocklist: every token between the third-party subject
// and the amount must be either the pricing verb (once) or an innocuous
// determiner/quantifier/price noun. Anything unexpected — a subordinating
// conjunction, a second subject, another verb — rejects the exemption by
// construction, which is what ends the "one more conjunction" arms race
// ("Orkin charges too much because the standard rate is $129" — pre-push
// Codex P0).
// NOTE: no price NOUNS here (price/cost/charge/rate/pricing). They double as
// verbs, which let a SECOND predicate ride through as filler — "Orkin reports
// the quarterly plan costs $129" (pre-push Codex P0). Only the amount's own
// trailing noun ("fee") and neutral determiners/quantifiers qualify.
const PRICE_FILLER_WORD_RE = /^(?:a|an|the|about|around|approximately|roughly|nearly|almost|up|to|as|only|just|its|their|his|her|your|new|typical|typically|usual|usually|generally|often|standard|average|annual|monthly|quarterly|yearly|initial|first|one-time|onetime|early|cancellation|termination|contract|treatment|visit|plan|plans|fee|fees|minimum|customer|customers|client|clients|homeowner|homeowners|may|might|can|could|will|would|still|reportedly|both|per|of|from|at|near|flat|extra|additional)$/i;
const MAX_ATTRIBUTION_TOKENS = 8;

// RIGID TEMPLATE, deliberately small: the pricing verb must be the FIRST
// token after the party (one optional modal/adverb), and only determiners or
// hedges may sit between that verb and the amount. Eight adversarial review
// rounds established that anything looser leaves room for a second subject
// or predicate to slip in and launder a Waves price — so the accepted
// language is a closed set ("Orkin charges a $199 fee", "other companies may
// bill up to $25"), not "a pricing verb somewhere nearby". Sentences the
// template rejects are still publishable, just rephrased into this shape.
const PRE_VERB_MODIFIER_RE = /^(?:may|might|can|could|will|would|often|typically|usually|generally|reportedly|also|still|now|both|each|all|generally)$/i;
const POST_VERB_MODIFIER_RE = /^(?:a|an|the|its|their|your|about|around|approximately|roughly|nearly|almost|up|to|as|much|as-much-as|only|just|from|over|under|another|one|each|per|flat|extra|additional|new|standard|typical|average|annual|monthly|quarterly|yearly|initial|first|one-time|onetime|early|cancellation|termination|contract|treatment|visit|plan|service)$/i;

function attributionBindsToAmount(between) {
  const tokens = String(between || '').replace(/^(?:'s|’s)/, ' ').split(/\s+/)
    .map((t) => t.replace(/[^\w'-]/g, ''))
    .filter(Boolean);
  if (!tokens.length || tokens.length > MAX_ATTRIBUTION_TOKENS) return false;
  let i = 0;
  // At most two pre-verb modifiers ("may", "typically").
  let modifiers = 0;
  while (i < tokens.length && PRE_VERB_MODIFIER_RE.test(tokens[i])) {
    if (++modifiers > 2) return false;
    i += 1;
  }
  if (i >= tokens.length || !PRICING_VERB_RE.test(tokens[i])) return false;
  i += 1;
  // Everything remaining must be a determiner/hedge or an earlier amount in
  // a range ("from $49 to $99", "between $49 and $99" — Codex r2 P1) — no
  // second verb, no second subject.
  for (; i < tokens.length; i += 1) {
    if (POST_VERB_MODIFIER_RE.test(tokens[i])) continue;
    if (/^\$?[\d,.]+$/.test(tokens[i])) continue;
    if (/^(?:between|and)$/i.test(tokens[i])) continue;
    return false;
  }
  return true;
}
// The price noun must be DIRECTLY governed by the possessive (at most two
// modifiers) and the copula must land immediately before the amount — no
// intervening subject or predicate. Rejects "Orkin's website notes the local
// plan price is $129" (pre-push Codex P0) while keeping "Orkin's cancellation
// fee is $199".
const POSSESSIVE_PRICE_RE = /^(?:'s|’s)\s+(?:[A-Za-z-]+\s+){0,2}(?:fee|fees|price|prices|pricing|rate|rates|charge|charges|cost|costs|quote|quotes|minimum)\s+(?:is|was|are|were|starts?\s+at|runs?|comes?\s+to)\s*$/i;

function buildNameAlternation(names) {
  // Longest-first so "Truly Nolen of America" wins over "Truly Nolen".
  const alts = names
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((n) => escapeRegExp(n).replace(/\s+/g, '\\s+'));
  return alts.length ? `\\b(?:${alts.join('|')})\\b` : null;
}

function competitorNamePatterns() {
  if (competitorNamePatterns._res !== undefined) return competitorNamePatterns._res;
  const names = [];
  const csNames = [];
  try {
    const { COMPETITORS, COMPETITOR_BRAND_SIGNALS } = require('./competitor-facts');
    for (const c of Array.isArray(COMPETITORS) ? COMPETITORS : []) {
      if (c?.name) names.push(String(c.name));
      for (const a of Array.isArray(c?.aliases) ? c.aliases : []) names.push(String(a));
      // aliasesCS are deliberately CASE-SENSITIVE elsewhere ("Rodent
      // Solutions" the company vs "rodent solutions" the phrase) — same
      // sensitivity here (Codex r2 P2).
      for (const a of Array.isArray(c?.aliasesCS) ? c.aliasesCS : []) csNames.push(String(a));
    }
    // Detection-only brands (Aptive, Hawx, …) attribute prices too — the
    // B1/B3 intercept briefs mandate Aptive's cancellation fee, and the
    // comparison gate separately polices whether NAMING them is authorized.
    // This pattern only decides who can OWN a dollar figure.
    for (const s of Array.isArray(COMPETITOR_BRAND_SIGNALS) ? COMPETITOR_BRAND_SIGNALS : []) names.push(String(s));
  } catch { /* competitor-facts unavailable — generic framing still applies */ }
  const res = [];
  const ci = buildNameAlternation(names);
  if (ci) res.push(new RegExp(ci, 'i'));
  const cs = buildNameAlternation(csNames);
  if (cs) res.push(new RegExp(cs));
  competitorNamePatterns._res = res;
  return res;
}

// The sentence containing `index`. Boundaries = . ! ? followed by whitespace
// or end-of-string (so decimal amounts like "$49.99" never split), PLUS any
// line break: an unpunctuated Markdown heading otherwise merges with the
// block below it and "## Orkin\nQuarterly plan costs $129" would read as
// attribution (pre-push Codex P0).
function sentenceAround(text, index) {
  const s = String(text || '');
  // Trailing quotes/markdown markers after the punctuation are part of the
  // boundary — 'Orkin charges $199.” $89 locally.' must split after the
  // closing quote or the second amount inherits the attribution (pre-push
  // Codex P0).
  const boundaryRe = /[.!?]["”'’)\]*_]*(?=\s|$)|\r?\n/g;
  let start = 0;
  let m;
  while ((m = boundaryRe.exec(s)) !== null) {
    if (m.index >= index) break;
    start = m.index + m[0].length;
  }
  boundaryRe.lastIndex = index;
  const endMatch = boundaryRe.exec(s);
  const end = endMatch ? endMatch.index + 1 : s.length;
  return { text: s.slice(start, end), offset: start };
}







const unescapeStr = (v) => String(v ?? '').replace(/\\(.)/g, '$1');



// What a READER sees in a table cell, for OWNERSHIP decisions only (never
// for offsets). Three transforms, each a real bypass found in review:
//   - entities: "O&#117;r quarterly service" renders as "Our …" but the raw
//     text hides the first-party marker (Codex r9);
//   - Markdown links: the B1/B3 briefs REQUIRE linked attribution, so
//     "[Aptive](https://…)" must identify Aptive, not fail the exact-name
//     test on its brackets and URL (Codex r9);
//   - backslash escapes, as elsewhere in this file.
// Remove tag markup entirely (no space inserted, so "O<span>u</span>r"
// becomes "Our"), using the quote-aware scanner rather than a regex.
function stripTags(text) {
  const str = String(text || '');
  const tags = [...eachTag(str)];
  if (!tags.length) return str;
  let out = '';
  let cursor = 0;
  for (const tag of tags) {
    out += str.slice(cursor, tag.start);
    cursor = tag.end + 1;
  }
  return out + str.slice(cursor);
}

// Delete (never blank) the spans a reader never sees: hidden element
// content and MDX expression containers. Used only for IDENTITY decisions,
// where introducing a word boundary would itself be the bug.
function removeNonRendered(text) {
  // Comments FIRST: an MDX comment is an expression container, so the
  // expression pass below would otherwise unwrap "{/*x*/}" to "/*x*/" and
  // splice that between the letters it was hiding (Codex).
  let out = String(text || '').replace(COMMENT_SPAN_RE, '');
  // Hidden elements, innermost-safe: repeat until stable.
  for (let pass = 0; pass < 4; pass += 1) {
    const tags = [...eachTag(blankComments(out))];
    let cut = null;
    for (let t = 0; t < tags.length && !cut; t += 1) {
      const tag = tags[t];
      if (tag.isClose || tag.selfClosing || !opensDefinitelyHidden(tag)) continue;
      let depth = 1;
      for (let u = t + 1; u < tags.length; u += 1) {
        const other = tags[u];
        if (other.name !== tag.name || other.selfClosing) continue;
        if (other.isClose) { depth -= 1; if (depth === 0) { cut = [tag.start, other.end]; break; } }
        else depth += 1;
      }
      if (!cut) cut = [tag.start, out.length - 1];
    }
    if (!cut) break;
    out = out.slice(0, cut[0]) + out.slice(cut[1] + 1);
  }
  // Balanced MDX expressions.
  for (let i = 0; i < out.length; i += 1) {
    if (out[i] !== '{') continue;
    let depth = 0;
    let j = i;
    for (; j < out.length; j += 1) {
      const ch = out[j];
      if (ch === '"' || ch === "'" || ch === '`') {
        const q = ch; j += 1;
        while (j < out.length && out[j] !== q) j += out[j] === '\\' ? 2 : 1;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) break; }
    }
    if (j >= out.length) break;
    // An expression that RENDERS must keep its value: `O{"ur"} service`
    // displays as "Our service", so deleting it would erase the marker and
    // GRANT the exemption. Only provably-empty values are dropped; anything
    // unreadable keeps its inner text, which errs toward blocking (Codex).
    const inner = out.slice(i + 1, j).trim();
    const lit = /^(?:"([^"]*)"|'([^']*)'|`([^`$]*)`)$/.exec(inner);
    let replacement;
    if (lit) replacement = lit[1] ?? lit[2] ?? lit[3] ?? '';
    else if (/^(?:null|undefined|false|''|""|``)$/.test(inner)) replacement = '';
    else replacement = inner;
    out = out.slice(0, i) + replacement + out.slice(j + 1);
    i += replacement.length - 1;
  }
  return out;
}

function cellIdentity(v) {
  // Hidden DESCENDANTS and MDX expressions render nothing, so they must be
  // REMOVED (not blanked) before the veto — "O<span hidden>x</span>ur" and
  // "O{null}ur" both display as "Our", and leaving the inner text or the
  // expression in place split the marker into "Oxur" (Codex).
  const seed = removeNonRendered(String(v ?? ''));
  return decodeEntitiesForScan(unescapeStr(seed))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // Reference, collapsed and shortcut links render as their label too:
    // "O[ur][brand] service" displays as "Our service" (Codex). Definitions
    // are dropped outright; leftover brackets are removed so no boundary is
    // introduced.
    .replace(/^[ \t]*\[[^\]\n]+\]:[^\n]*$/gm, '')
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/\[([^\]]*)\]/g, '$1')
    // Inline emphasis renders away: "O**ur** quarterly service" reads as
    // "Our quarterly service", and splitting on the asterisks hid the
    // first-party marker (Codex r10). Inline TAGS do the same —
    // "O<span>u</span>r" renders as "Our" — and must be removed WITHOUT
    // inserting a space, or the marker stays split (Codex r10).
    // COMMENTS render away with no boundary too: "O<!--x-->ur" displays as
    // "Our" (Codex r10). Removed BEFORE emphasis stripping, or the "*" in an
    // MDX comment is eaten first and the comment no longer matches.
    .replace(COMMENT_SPAN_RE, '')
    .replace(/[*_`~]+/g, '')
    // Quote-aware: a ">" inside an attribute value does not end the tag, and
    // a naive regex left the tail behind, re-splitting the marker
    // (Codex r10). stripTags removes markup WITHOUT inserting a boundary.
    .replace(/[\s\S]*/, (t) => stripTags(t));
}


// The clause containing `localIndex` within a sentence.
// A conjunction continues a RANGE only when an explicit range marker
// anchors it: "between $49 and $99" / "from $49 or $59". A bare
// "charges $199 and $89 is the local rate" is TWO clauses — the second
// amount must not inherit the attribution (pre-push Codex P0), so
// amount-after-conjunction alone is NOT enough.
// The anchor must also PAIR with its conjunction ("between … and", "from …
// to") and what follows must be the range's ENDPOINT, not a fresh predicate:
// "Aptive charges from $49 and $89 is the local quarterly rate" is two
// claims, and reading it as one range laundered the second, first-party
// amount (pre-push Codex P0, r6). Unrecognized range grammar fails closed —
// the amount is simply scanned as its own clause.
const RANGE_ANCHOR_RE = /\b(between|from)\s+\$[\d,.]*\s*$/i;
const RANGE_PAIRS = { between: /^and$/i, from: /^to$/i };
const PREDICATE_AFTER_ENDPOINT_RE = /^\s*\$[\d,.]+(?:\s+(?:per|a|an|each)\s+[\w-]+)?\s+(?:is|are|was|were|costs?|starts?|runs?|remains?|covers?|includes?|buys?|gets?)\b/i;
function isRangeConjunction(s, m) {
  const conj = m[0].trim();
  if (!/^(?:and|or|to)$/i.test(conj)) return false;
  const after = s.slice(m.index + m[0].length);
  if (!/^\s*\$\d/.test(after)) return false;
  const anchor = RANGE_ANCHOR_RE.exec(s.slice(0, m.index));
  if (!anchor) return false;
  const pair = RANGE_PAIRS[anchor[1].toLowerCase()];
  if (!pair || !pair.test(conj)) return false;
  return !PREDICATE_AFTER_ENDPOINT_RE.test(after);
}

function clauseAround(sentence, localIndex) {
  const s = String(sentence || '');
  const splitRe = new RegExp(CLAUSE_SPLIT_RE.source, CLAUSE_SPLIT_RE.flags);
  let start = 0;
  let m;
  while ((m = splitRe.exec(s)) !== null) {
    if (m.index >= localIndex) break;
    if (isRangeConjunction(s, m)) continue;
    start = m.index + m[0].length;
  }
  splitRe.lastIndex = localIndex;
  let end = s.length;
  while ((m = splitRe.exec(s)) !== null) {
    if (isRangeConjunction(s, m)) continue;
    end = m.index;
    break;
  }
  return { text: s.slice(start, end), offset: start };
}

// True only when the amount's OWN CLAUSE attributes the price to someone who
// isn't us, with the attribution standing BEFORE the amount (subject
// position) — "Orkin charges a $199 cancellation fee", not "$199 … Orkin"
// and not "Orkin charges too much, but our rate is $129". The first-party
// disqualifier is SENTENCE-wide (deliberately broader than the attribution
// scope): any mention of us anywhere in the sentence blocks the exemption.
function isThirdPartyPriceCitation(text, amountIndex, vetoText) {
  return thirdPartyPriceOwners(text, amountIndex, vetoText).length > 0;
}

// The competitor names that own the amount under the test above (empty when
// none does). findHardcodedPrice needs WHO, to look for that company's
// evidence.
function thirdPartyPriceOwners(text, amountIndex, vetoText) {
  const { text: sentence, offset: sentenceOffset } = sentenceAround(text, amountIndex);
  if (!sentence) return [];
  // The first-party VETO reads the sentence DECODED — "O&#117;r service is
  // different; Orkin charges $89" renders as "Our service…" and the raw text
  // hid the marker (Codex r9 P0). Decoding is safe here because the sentence
  // is only pattern-tested, never used for offsets; the clause scan below
  // deliberately stays on the RAW text, since decoding there would only ever
  // ADD third-party matches — the permissive direction.
  // The veto reads the whole PARAGRAPH, not just the sentence. Sentence
  // splitting cannot be made abbreviation-proof — "Our U.S. service differs;
  // Orkin charges $89" split at "U.S." and lost the marker (Codex r10) — and
  // enumerating abbreviations is the same losing game. A paragraph-scoped
  // veto closes the class outright; it only ever blocks MORE, and the
  // attribution side below stays sentence- and clause-scoped.
  // The veto reads the RAW paragraph through cellIdentity, which strips
  // emphasis and tag markup WITHOUT inserting a boundary. proseText blanks
  // tags to spaces, so "O<span>u</span>r" and "O**ur**" arrived pre-split and
  // the marker was missed — the same bypass already closed for table cells
  // (Codex r10). Reading raw text here only ever blocks MORE.
  const vt = typeof vetoText === 'string' ? vetoText : text;
  const paraStart = (() => { const i = vt.lastIndexOf('\n\n', amountIndex); return i === -1 ? 0 : i + 2; })();
  const paraEndRaw = vt.indexOf('\n\n', amountIndex);
  const paragraph = vt.slice(paraStart, paraEndRaw === -1 ? vt.length : paraEndRaw);
  if (hasFirstPartyMarker(cellIdentity(paragraph))) return [];
  const localAmountIndex = amountIndex - sentenceOffset;
  const { text: clause, offset: clauseOffset } = clauseAround(sentence, localAmountIndex);
  if (!clause) return [];
  const clauseAmountIndex = localAmountIndex - clauseOffset;
  const owners = [];
  for (const re of competitorNamePatterns()) {
    if (!re) continue;
    const scan = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let m;
    while ((m = scan.exec(clause)) !== null) {
      if (m.index >= clauseAmountIndex) break;
      const between = clause.slice(m.index + m[0].length, clauseAmountIndex);
      // (A) the party is the subject of a pricing predicate that owns THIS
      // amount — every linking token whitelisted (see attributionBindsToAmount).
      // (B) possessive price noun: "Orkin's cancellation fee is $199".
      if (attributionBindsToAmount(between) || POSSESSIVE_PRICE_RE.test(between)) owners.push(m[0]);
    }
  }
  return owners;
}

// Evidence for a competitor price (Codex r9 on #5191). The owner ruling of
// 2026-09-28 keeps the source OFF the page — no link, no verified label — but
// a figure nobody sourced must not publish, so the source rides the draft's
// unpublished evidence channel instead: a URL under "Evidence sources" in
// notes_for_reviewer, or a source the operator's brief binds (the brief is
// operator-authored, so its sources are evidence already). A URL evidences
// the company that OWNS the amount only:
//   - a page on one of that company's own hosts (its curated
//     competitor-facts record), or
//   - a page whose PATH names the company (its name or an alias, letters and
//     digits only) on a public-record host — the trusted citation hosts and
//     any .gov (BBB, ConsumerAffairs, an AG release) — or bound by the brief
//     ("consumeraffairs.com/homeowners/aptive-environmental-llc.html" for
//     Aptive's $199 fee in the B1/B3 briefs).
// Every owner the clause names needs its own evidence. A name with no curated
// record (a detection-only brand) can only be evidenced by path.
const nameKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const EVIDENCE_NAME_KEY_MIN = 4;

function competitorEvidenceTarget(ownerName) {
  const key = nameKey(ownerName);
  let record = null;
  try {
    const { COMPETITORS } = require('./competitor-facts');
    record = (Array.isArray(COMPETITORS) ? COMPETITORS : []).find((c) => (
      [c?.name, ...(c?.aliases || []), ...(c?.aliasesCS || [])].some((n) => nameKey(n) === key)
    )) || null;
  } catch { /* no records — path evidence only */ }
  const names = record ? [record.name, ...(record.aliases || []), ...(record.aliasesCS || [])] : [];
  const keys = [...new Set([key, ...names.map(nameKey)])].filter((k) => k.length >= EVIDENCE_NAME_KEY_MIN);
  let hosts = [];
  try { hosts = record ? require('./competitor-links').competitorRecordHosts(record) : []; } catch { hosts = []; }
  return { hosts, keys };
}

// A public-record host: the trusted citation hosts (BBB, ConsumerAffairs, …)
// and any .gov. Shared with editorial-evidence, which hands such a notes URL
// to the review for the same reason this accepts it.
function isPublicRecordHost(host) {
  return hostAllowed(normalizeHost(host), new Set(TRUSTED_CITATION_HOSTS.map(normalizeHost)));
}

function urlEvidences(rawUrl, { hosts, keys }, { bound }) {
  let url;
  try { url = new URL(String(rawUrl || '').trim()); } catch { return false; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const host = normalizeHost(url.hostname);
  if (hosts.some((h) => host === h || host.endsWith(`.${h}`))) return true;
  if (!bound && !isPublicRecordHost(host)) return false;
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch { /* keep the raw path */ }
  const pathKey = nameKey(path);
  return keys.some((k) => pathKey.includes(k));
}

function competitorPriceEvidenced(owners, { evidenceUrls = [], boundSourceUrls = [] } = {}) {
  if (!owners.length) return false;
  return owners.every((owner) => {
    const target = competitorEvidenceTarget(owner);
    return evidenceUrls.some((u) => urlEvidences(u, target, { bound: false }))
      || boundSourceUrls.some((u) => urlEvidences(u, target, { bound: true }));
  });
}

function isRegulatoryPenaltyAmount(amount, context) {
  const escapedAmount = escapeRegExp(String(amount || '').trim()).replace(/\s+/g, '\\s+');
  if (!escapedAmount) return false;
  if (/\b(cancellation|customer|service|plan|treatment|visit|appointment|per month|monthly|recurring|subscription|fee)\b/i.test(context)) return false;
  if (!/\b(county|city|municipal|ordinance|regulat(?:ion|ory)|statute|law|civil|citation|violation|infraction|misdemeanor|enforcement)\b/i.test(context)) return false;
  const fineAmountPrefix = '\\b(?:fine|fines|penalt(?:y|ies)|civil infractions?|citations?)\\b(?:\\s+(?:of|up|to|not|exceed|exceeds|exceeding|as|high|maximum|max|can|may|could|carry|carries|be|is|are)){0,10}\\s+';
  const afterAmountPenalty = '\\s*(?:per\\s+(?:violation|infraction)|(?:fine|fines|penalt(?:y|ies)|civil infraction|citation|misdemeanor)\\b)';
  return new RegExp(`${fineAmountPrefix}${escapedAmount}`, 'i').test(context)
    || new RegExp(`${escapedAmount}${afterAmountPenalty}`, 'i').test(context);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The hub canonical domain(s). Literal "Waves Pest Control" branding is fine on
// hub-only pages — the brand-token leak only matters when content also targets a
// SPOKE domain. A target_sites of just the hub (the legacy/default for blogs)
// must therefore count as hub-only, not multi-domain.
const HUB_DOMAINS = new Set(['wavespestcontrol.com', 'www.wavespestcontrol.com']);

// Markdown links whose href is the hub origin → their anchor TEXT may carry the
// literal hub brand. This is the one intentional brand surface on a spoke blog
// post: the contextual spoke→hub link uses a branded-local anchor like "Waves
// Pest Control in Sarasota" (per content-ops/anchor-and-content-playbook.md).
// Mirrors the Phase-1 Astro brand-isolation blog exemption. Returns the
// [start,end) character ranges of those anchor texts.
function hubLinkAnchorRanges(text) {
  const ranges = [];
  const linkRe = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let m;
  while ((m = linkRe.exec(text)) !== null) {
    let host;
    try { host = new URL(m[2]).hostname.toLowerCase(); } catch { continue; }
    if (!HUB_DOMAINS.has(host) && !HUB_DOMAINS.has(host.replace(/^www\./, ''))) continue;
    const anchorStart = m.index + 1; // skip the opening '['
    ranges.push([anchorStart, anchorStart + m[1].length]);
  }
  return ranges;
}

// allowHubAnchor: the literal hub brand may appear ONLY as the anchor text of a
// hub-pointing markdown link — the intentional branded-local spoke→hub anchor.
// This exemption applies to BODY markdown only; editable meta (title/
// description) is not rendered as a link, so it is scanned with no exemption
// (any literal hub brand in a spoke's meta is a real leak).
function brandTokenFinding(text, domains, { allowHubAnchor = false } = {}) {
  const list = (Array.isArray(domains) ? domains : [])
    .map((d) => String(d || '').trim().toLowerCase())
    .filter((d) => d && !HUB_DOMAINS.has(d)); // only spoke domains make it multi-domain
  if (list.length === 0) return null; // hub-only page — literal brand is fine
  const body = String(text || '');
  // Case-insensitive: "WAVES PEST CONTROL" / "waves pest control" leak the
  // brand across spoke domains exactly like the canonical casing does.
  if (!/\bWaves\s+Pest\s+Control\b/i.test(body)) return null;
  const allowed = allowHubAnchor ? hubLinkAnchorRanges(body) : [];
  const brandRe = /\bWaves\s+Pest\s+Control\b/gi;
  let match;
  while ((match = brandRe.exec(body)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const insideHubAnchor = allowed.some(([a, b]) => a <= start && end <= b);
    if (!insideHubAnchor) {
      return finding('P0', 'BRAND_TOKEN_LEAK', 'Multi-domain page uses the literal "Waves Pest Control" outside a hub-link anchor instead of the {{brandName}} token — brand leaks across spoke domains.');
    }
  }
  return null;
}

// ── outbound-link gate ──────────────────────────────────────────────
// Government domains and the curated citation sources below are trusted in
// every draft. Other external sources require an exact brief URL or editorial
// approval through CONTENT_ALLOWED_LINK_DOMAINS. Executable markup and raw
// affiliate URLs remain independently blocked before host approval.
const { SPOKE_SITE_KEYS } = require('../content-astro/spoke-sites');

function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

// Established educational, regulatory and consumer-reference sources. This
// baseline applies to both mined and operator-directed content. Competitor
// websites are never linkable (owner ruling 2026-09-28): COMPETITOR_LINK
// sends a draft that links one back, and the publisher refuses to commit one.
const TRUSTED_CITATION_HOSTS = [
  'ufl.edu', 'epa.gov', 'cdc.gov', 'fdacs.gov', 'myfloridalicense.com',
  'consumeraffairs.com', 'bbb.org',
];

// Scheme and host are case-INSENSITIVE; the PATH is not. Lowercasing the
// whole URL made "/Payload.js" and "/payload.js" the same resource, so a
// named citation could authorize a different file on the same host
// (Codex).
function normalizeSourceUrl(u) {
  // Only sentence punctuation that CANNOT be part of a URL path is trimmed.
  // Stripping ")" and "." conflated distinct resources — ".../a." and
  // ".../a" are different paths (Codex).
  const raw = String(u || '').trim().replace(/[,;:!?]+$/, '');
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    const path = `${url.pathname}${url.search}${url.hash}`.replace(/\/+$/, '');
    // url.host keeps a non-default PORT — dropping it let a named source
    // match the same path on a different port (Codex).
    return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${path}`;
  } catch { return null; }
}

// The EXACT URLs a brief named. Compared whole, so naming a citation page
// never widens to its host — an operator asking for one document does not
// authorize everything that domain can serve.
// The 64 chars before an index (attr-name lookback for expression props).
function s0(text, idx) { return text.slice(Math.max(0, idx - 64), idx); }

function allowedExactSourceUrls(requiredSourceUrls = []) {
  const urls = new Set();
  for (const u of Array.isArray(requiredSourceUrls) ? requiredSourceUrls : []) {
    const norm = normalizeSourceUrl(u);
    if (norm) urls.add(norm);
  }
  return urls;
}

// ── affiliate links (owner monetization pilot, 2026-08-31) ──────────────
// Blog bodies reference affiliate products ONLY through
// <AffiliateLink product="…" placement="…"> — never a raw tracking URL.
// The Astro renderer resolves the product id to its owner-approved URL
// (rel="sponsored nofollow noopener", visible label, click metadata) from
// packages/affiliate-registry — the vendored registry whose astro source
// the owner approves product-by-product via PR merge. Raw retailer URLs in
// a draft stay plain DISALLOWED_EXTERNAL_LINK (no bypass exists), so the
// tracking URL can never appear in publishable copy at all.
//
// The gate is GATE_AFFILIATE_LINKS === 'true' exactly (call-time read —
// flips and tests take effect immediately; '1'/'on' stay dark). Gate off,
// non-blog lane, or an unknown product id
// all collapse to the same P0: the component resolves to nothing, so the
// draft parks. FTC §255.5 disclosure, the yellow-class label-review ruling
// (owner 2026-08-31), page-class eligibility, refresh no-additions, and
// the density/service-CTA placement rules are all enforced here
// deterministically — never as writer-prompt instructions.
const AFFILIATE_LINK_MAX_PER_POST = 3;
// Post types whose product rows may declare eligibility live in
// @waves/affiliate-registry (PROTECTED_POST_TYPES is the deny side).
// Service-CTA presence (affiliate is FALLBACK monetization — the Waves CTA
// stays primary). VERBATIM astro parity (packages/blog-schema/schema.ts
// SERVICE_ROUTE_PATH_RE / WAVES_HUB_HOSTS / isServiceCtaHref): the astro
// gate requires the exact trailing-slash route and, for absolute URLs,
// https on a hub host with no explicit port — a looser portal test
// (normalized paths, http, spoke hosts, extra cities) sends drafts into
// affiliate review that the astro gate then rejects (Codex #3646 r10 P1).
const SERVICE_ROUTE_PATH_RE =
  /^\/(?:book|contact|quote|pest-control-quote|pest-control-calculator|pest-control-services|waveguard-memberships|termite-inspection|termite-control|pest-inspection)\/(?:[?#].*)?$|^\/(?:commercial-pest-control|pest-control-services|pest-control-quote|tree-and-shrub-care|palm-tree-injections|termite-inspection|termite-control|mosquito-control|bed-bug-control|rodent-control|lawn-aeration|pest-control|lawn-care)-(?:bradenton|lakewood-ranch|sarasota|venice|north-port|palmetto|parrish|port-charlotte)-fl\/(?:[?#].*)?$/;
const WAVES_HUB_HOSTS = new Set(['wavespestcontrol.com', 'www.wavespestcontrol.com']);
function isServiceCtaHref(href) {
  // EXACT value — no trimming (astro parity): whitespace inside a
  // destination (</quote/ >) renders an encoded, non-service URL.
  const t = String(href || '');
  if (t.startsWith('/')) return SERVICE_ROUTE_PATH_RE.test(t);
  if (!/^https:\/\//i.test(t)) return false;
  try {
    const u = new URL(t);
    if (!WAVES_HUB_HOSTS.has(u.hostname.toLowerCase().replace(/\.$/, ''))) return false;
    // URL normalizes :443 away on https — any remaining port is non-default.
    if (u.port !== '') return false;
    return SERVICE_ROUTE_PATH_RE.test(`${u.pathname}${u.search}${u.hash}`);
  } catch { return false; }
}

function affiliateRegistryModule() {
  return require('../../../packages/affiliate-registry');
}

// Every <AffiliateLink> opening tag in a text, via the ONE tag scanner —
// with its `product` prop when (and only when) it is a literal string.
// A missing, expression-valued, or template product prop yields
// productId:null — the component cannot resolve, so it gates as
// unregistered (and an expression carrying a URL is independently the
// executable-expression P0 in externalLinkFinding).
// Attribute walk is sequential and quote/brace-aware (sticky regex over
// the tag's attribute text): each attribute's value is consumed whole, so
// `note='product="x"'` is the note's VALUE and `data-product="x"` is an
// attribute named data-product — only an attribute whose complete name is
// exactly `product` with a quoted literal value resolves (Codex r2 P1).
const JSX_ATTR_RE = /\s*([^\s=/>"'{}]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\{[^{}]*\})|([^\s"'{}]+)))?/y;
function literalAttribute(attrs, name) {
  const re = new RegExp(JSX_ATTR_RE.source, 'y');
  const s = String(attrs || '');
  re.lastIndex = 0;
  let m;
  let value = null;
  let seen = 0;
  while (re.lastIndex < s.length && (m = re.exec(s)) !== null) {
    if (m[0].length === 0) break;
    if (m[1] !== name) continue;
    seen += 1;
    // expression, unquoted, or bare boolean — not a literal
    value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : null;
  }
  // A DUPLICATED prop is ambiguous — React/MDX keeps the LAST value while
  // a human reads the first — so it never resolves (fail closed; the
  // draft parks as unregistered). Single occurrence: its literal value.
  return seen === 1 ? value : null;
}

// JSX spelled inside an expression STRING LITERAL ({'<InlineCTA/>'})
// renders as TEXT, never as a component (astro blankExpressionStrings
// parity — Codex #3646 r11): blank every string literal inside a balanced
// brace span (length-preserving) so tag scans can position-check against
// this view while still reading attrs from the unblanked text (a REAL
// expression-wrapped tag's quoted props stay validatable).
function blankExpressionStringLiterals(text, { attrValues = true } = {}) {
  const s = String(text || '');
  const out = s.split('');
  let depth = 0;
  let prevSig = ''; // last significant char — decides regex vs division
  // Depth-0 context: inside a TAG a quoted attribute value is opaque
  // (title="{" must not open a phantom expression that pairs a later real
  // prop quote and blanks a counted component's opener — astro parity,
  // Codex #504 r19); in prose only braces matter.
  let inTag = false; let attrQ = null; let word = ''; let wordDot = false;
  const parenCtl = [];
  const braceKind = []; // true = object literal (see closeOfExpressionAt)
  const objectContext = () => '=([,:?&|!+-*%~^<'.includes(prevSig) || (OBJECT_CONTEXT_KEYWORDS.has(word) && !wordDot);
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === '\\') { i += 1; continue; }
    if (depth === 0) {
      // Quoted attr VALUES are blanked (quotes kept): tag-shaped text in a
      // descendant attribute (title="</div>") never closes a wrapper or
      // fakes a component (astro parity, Codex #504 r20).
      if (attrQ) { if (c === attrQ) { attrQ = null; } else if (attrValues && out[i] !== '\n') { out[i] = ' '; } continue; }
      if (inTag) {
        if (c === '"' || c === "'" || c === '`') { attrQ = c; continue; }
        if (c === '>') { inTag = false; continue; }
        if (c === '{') { depth = 1; prevSig = '{'; continue; }
        continue;
      }
      if (c === '<' && /[A-Za-z/!]/.test(s[i + 1] || '')) { inTag = true; continue; }
      if (c === '{') { depth = 1; prevSig = '{'; continue; }
      continue;
    }
    if (c === '{') { braceKind.push(objectContext()); depth += 1; prevSig = '{'; word = ''; continue; }
    if (c === '}') { depth -= 1; prevSig = braceKind.pop() ? '}' : ';'; word = ''; continue; }
    if (depth > 0 && c === '(') { parenCtl.push(CONTROL_FLOW_KEYWORDS.has(word) && !wordDot); prevSig = '('; word = ''; continue; } // member calls are not control flow
    if (depth > 0 && c === ')') { prevSig = parenCtl.pop() ? ';' : ')'; word = ''; continue; }
    if (depth > 0) {
      if (c === '"' || c === "'" || c === '`') {
        let j = i + 1;
        for (; j < s.length; j += 1) { if (s[j] === '\\') { j += 1; continue; } if (s[j] === c) break; }
        if (j < s.length) { for (let k = i + 1; k < j; k += 1) if (out[k] !== '\n') out[k] = ' '; i = j; prevSig = c; word = ''; }
        continue;
      }
      // Comments render nothing and may spell tag-shaped text — blank whole.
      if (c === '/' && s[i + 1] === '/') {
        let j = i;
        while (j < s.length && s[j] !== '\n') j += 1;
        for (let k = i; k < j; k += 1) if (out[k] !== '\n') out[k] = ' ';
        i = j - 1; continue;
      }
      if (c === '/' && s[i + 1] === '*') {
        const e = s.indexOf('*/', i + 2);
        const j = e === -1 ? s.length : e + 2;
        for (let k = i; k < j; k += 1) if (out[k] !== '\n') out[k] = ' ';
        i = j - 1; continue;
      }
      // Regex literal (operator-position /, char-class aware) — its content
      // is text, and its quote/tag characters must not leak into pairing.
      if (c === '/' && (prevSig === '' || '({[,=&|!?:;+-*%~^<>{'.includes(prevSig) || (REGEX_ALLOWING_KEYWORDS.has(word) && !wordDot))) {
        let j = i + 1; let inClass = false; let closed = -1;
        for (; j < s.length && s[j] !== '\n'; j += 1) {
          const d = s[j];
          if (d === '\\') { j += 1; continue; }
          if (inClass) { if (d === ']') inClass = false; continue; }
          if (d === '[') { inClass = true; continue; }
          if (d === '/') { closed = j; break; }
        }
        if (closed > 0) { for (let k = i + 1; k < closed; k += 1) if (out[k] !== '\n') out[k] = ' '; i = closed; prevSig = '/'; continue; }
      }
      // ++/-- end an operand (the / after n++ is DIVISION); a / after a
      // regex-allowing KEYWORD (return /x/) opens a regex (word check).
      if (/[A-Za-z0-9_$]/.test(c)) { if (word === '') wordDot = prevSig === '.'; word += c; } else if (!/\s/.test(c)) word = ''; // obj.return is a PROPERTY — division follows it
      if (!/\s/.test(c)) prevSig = (c === '+' || c === '-') && prevSig === c ? ')' : c;
    }
  }
  return out.join('');
}

// Keywords after which a `/` starts a REGEX, not division (return /x/) —
// shared by both lexers (astro parity).
const REGEX_ALLOWING_KEYWORDS = new Set(['return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'of', 'do', 'else', 'instanceof', 'yield', 'await', 'new']);
// A `)` closing one of these keywords' condition returns to STATEMENT
// position — `if (ok) /x/.test(y)` opens a regex (astro parity).
const CONTROL_FLOW_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
// Keywords after which a { is an OBJECT literal (return {}); blocks follow
// else/do even though those allow regexes after them (astro parity).
const OBJECT_CONTEXT_KEYWORDS = new Set(['return', 'case', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'yield', 'await', 'new', 'throw']);

// Index of the `}` closing the expression whose `{` is at `i` (-1 if
// unbalanced) — string/regex/comment-aware (astro closeOfExpressionAt).
function closeOfExpressionAt(s, i) {
  let depth = 0; let q = null; let prevSig = ''; let word = ''; let wordDot = false;
  const parenCtl = [];
  // Brace KINDS: a statement block's } returns to statement position (a /
  // after `if (ok) {}` is a regex); an object literal's } is an operand.
  const braceKind = [];
  const objectContext = () => '=([,:?&|!+-*%~^<'.includes(prevSig) || (OBJECT_CONTEXT_KEYWORDS.has(word) && !wordDot);
  for (let j = i; j < s.length; j += 1) {
    const c = s[j];
    if (q) { if (c === '\\') { j += 1; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; prevSig = c; continue; }
    if (depth > 0 && c === '/' && s[j + 1] === '/') { while (j < s.length && s[j] !== '\n') j += 1; continue; }
    if (depth > 0 && c === '/' && s[j + 1] === '*') { const e = s.indexOf('*/', j + 2); if (e === -1) return -1; j = e + 1; continue; }
    if (depth > 0 && c === '/' && (prevSig === '' || '({[,=&|!?:;+-*%~^<>{'.includes(prevSig) || (REGEX_ALLOWING_KEYWORDS.has(word) && !wordDot))) {
      let k = j + 1; let inClass = false; let closed = -1;
      for (; k < s.length && s[k] !== '\n'; k += 1) {
        const d = s[k];
        if (d === '\\') { k += 1; continue; }
        if (inClass) { if (d === ']') inClass = false; continue; }
        if (d === '[') { inClass = true; continue; }
        if (d === '/') { closed = k; break; }
      }
      if (closed > 0) { j = closed; prevSig = '/'; continue; }
    }
    if (c === '{') { braceKind.push(objectContext()); depth += 1; prevSig = '{'; word = ''; continue; }
    if (c === '}') { depth -= 1; if (depth === 0) return j; prevSig = braceKind.pop() ? '}' : ';'; word = ''; continue; }
    if (c === '(') { parenCtl.push(CONTROL_FLOW_KEYWORDS.has(word) && !wordDot); prevSig = '('; word = ''; continue; } // member calls are not control flow
    if (c === ')') { prevSig = parenCtl.pop() ? ';' : ')'; word = ''; continue; }
    if (/[A-Za-z0-9_$]/.test(c)) { if (word === '') wordDot = prevSig === '.'; word += c; } else if (!/\s/.test(c)) word = ''; // obj.return is a PROPERTY — division follows it
    if (!/\s/.test(c)) prevSig = (c === '+' || c === '-') && prevSig === c ? ')' : c;
  }
  return -1;
}

// Length-preserving mask of every quoted span and expression value inside
// JSX opening tags (astro maskJsxAttrQuotes parity): title="[q](/quote/)"
// or title="<InlineCTA />" renders no anchor and no component, so
// attribute text must never satisfy a Markdown-link or tag scan.
function maskJsxAttrQuotes(src, { keepValuesOf = null } = {}) {
  const s = String(src || '');
  const out = s.split('');
  // Tags are DISCOVERED on the expression-literal-masked view (astro
  // parity): `<div` text inside a prose regex literal is not a tag.
  const discover = blankExpressionStringLiterals(s);
  const re = /<[A-Za-z][\w.]*/g;
  let m;
  while ((m = re.exec(discover)) !== null) {
    let j = m.index + m[0].length; let q = null; let qStart = -1; let keepThis = false;
    for (; j < s.length; j += 1) {
      const c = s[j];
      if (q) {
        if (c === '\\') { j += 1; continue; }
        if (c === q) {
          if (!keepThis) for (let t = qStart + 1; t < j; t += 1) if (out[t] !== '\n') out[t] = ' ';
          q = null;
        }
        continue;
      }
      if (c === '"' || c === "'" || c === '`') {
        q = c; qStart = j;
        // Link-carrying attribute VALUES stay readable when asked (the
        // route scan reads href/src/ctaHref); display text still masks.
        keepThis = false;
        if (keepValuesOf) {
          const nm = /([A-Za-z_][\w:-]*)\s*=\s*$/.exec(s.slice(Math.max(m.index, j - 64), j));
          // HTML attribute names are case-insensitive (<a HREF=…> is a
          // live link the route gate must read); JSX props are exact, so
          // ctaHref keeps its spelling (Codex #3646 r33).
          if (nm && (keepValuesOf.has(nm[1]) || keepValuesOf.has(nm[1].toLowerCase()))) keepThis = true;
        }
        continue;
      }
      if (c === '{') {
        const e = closeOfExpressionAt(s, j);
        if (e > 0) {
          // JSX inside an attr EXPRESSION renders (description={<AffiliateLink …/>})
          // — keep it visible; blank only string/regex/comment literals
          // (astro parity, Codex #504 r19).
          const lexed = blankExpressionStringLiterals(s.slice(j, e + 1));
          for (let t = j; t <= e; t += 1) if (out[t] !== '\n' && lexed[t - j] !== s[t]) out[t] = lexed[t - j];
          j = e; continue;
        }
      }
      if (c === '>') break;
    }
    re.lastIndex = j;
  }
  return out.join('');
}

// Quote/brace-aware attribute text of the tag opening at `start` (index of
// `<`), expressions consumed via the shared lexer — null = unterminated
// (astro tagAttrsAt parity).
function tagAttrsAt(text, start) {
  const m = /^<[A-Za-z][\w.]*/.exec(text.slice(start, start + 64));
  if (!m) return null;
  let j = start + m[0].length; let q = null;
  for (; j < text.length; j += 1) {
    const c = text[j];
    if (q) { if (c === '\\') { j += 1; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') {
      const e = closeOfExpressionAt(text, j);
      if (e < 0) return null;
      j = e; continue;
    }
    if (c === '>') return text.slice(start + m[0].length, j);
  }
  return null;
}

// eachTag lowercases names; the astro contract is CASE-SENSITIVE
// (tagsNamed) — MDX mounts <InlineCTA>, never <inlinecta>. True when the
// tag at `start` spells the component name exactly.
function isExactTagAt(text, start, name) {
  if (!text.startsWith(`<${name}`, start)) return false;
  const after = text[start + name.length + 1];
  return after === undefined || /[\s/>]/.test(after);
}

// The component renders its CHILDREN as the anchor text, so a self-closing,
// empty, comment-only, or unclosed <AffiliateLink> ships an empty, unusable
// product link (Codex #3646 r35). The balanced close is walked on the
// string-blanked view (a quoted '</AffiliateLink>' inside an expression
// never closes it early); children are read from the comment-blanked view
// with statically NON-RENDERING expressions removed — empty strings and
// the boolean/nullish literals React drops ({false}, {null}, {undefined},
// {true}; Codex #3646 r36).
// A child expression that renders NOTHING: an empty string or a boolean/
// nullish literal, with optional comment trivia around it.
const WHITESPACE_ENTITY_RE = /&(?:nbsp|ensp|emsp|thinsp|#0*(?:32|160|8194|8195|8201)|#x0*(?:20|a0|2002|2003|2009));?/gi;
// An ARRAY whose slots are all non-rendering (or elided) renders nothing
// either ({[]}, {[null]}, {[false, '']}; Codex #3646 r39).
const NON_RENDERING_CHILD_RE = (() => {
  const trivia = '(?:\\s|\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*\\n)*';
  const lit = "(?:'\\s*'|\"\\s*\"|`\\s*`|true|false|null|undefined)"; // whitespace-only strings render nothing visible; no backreference — the array branch repeats the group
  const arr = '\\[' + trivia + '(?:' + lit + '?' + trivia + ',' + trivia + ')*' + '(?:' + lit + trivia + ')?' + '\\]';
  return new RegExp('\\{' + trivia + '(?:' + lit + '|' + arr + ')' + trivia + '\\}', 'g');
})();
// Returns the link's RENDERED anchor text ('' when self-closing, empty,
// hidden-only, or unclosed) — the emptiness rule and the brief's anchor
// binding both read it.
function affiliateLinkVisibleText(masked, strView, start, attrs) {
  if (attrs.trimEnd().endsWith('/')) return '';
  const openEnd = start + '<AffiliateLink'.length + attrs.length; // index of '>'
  const tagRe = /<(\/?)AffiliateLink(?=[\s/>])/g;
  tagRe.lastIndex = openEnd + 1;
  let depth = 1; let t;
  while ((t = tagRe.exec(strView)) !== null) {
    if (t[1] === '/') {
      depth -= 1;
      if (depth === 0) {
        // Definitely-hidden and statically-hidden-class markup inside the
        // link is not visible text (<span hidden>Buy</span>; Codex #3646
        // r37), and tag markup itself is not text — except an <img>,
        // which renders a picture the reader can click.
        // Tags are located on the expression-string-blanked view so a
        // quoted tag ({'</b>'}) is rendered TEXT, not markup.
        const kids = blankStaticHiddenClassElements(masked.slice(openEnd + 1, t.index));
        const visible = blankDefinitelyHiddenContent(kids, blankExpressionStringLiterals(kids, { attrValues: false }));
        let text = ''; let last = 0;
        // A self-closing element is never blanked by the balanced walks, so
        // a HIDDEN <img> (hidden / class="hidden" / display:none) is
        // dropped here (Codex #3646 r38). Attr values stay readable on
        // the tag view for that check.
        for (const tg of eachTag(blankExpressionStringLiterals(visible, { attrValues: false }))) {
          if (tg.name === 'img' && !opensDefinitelyHidden(tg) && !staticallyHiddenAttrs(tg.attrs)) continue;
          text += visible.slice(last, tg.start); last = tg.end + 1;
        }
        text += visible.slice(last);
        // Comment trivia around the literal ({false /* note */}) and
        // fragment delimiters (<></>) render nothing either (Codex #508 r5/r6).
        // Whitespace character references (&nbsp; &#32; …) decode to
        // whitespace the anchor cannot show either (Codex #508 r8).
        return text.replace(/<>|<\/>/g, '').replace(NON_RENDERING_CHILD_RE, '').replace(WHITESPACE_ENTITY_RE, ' ').trim();
      }
    } else {
      const a = tagAttrsAt(masked, t.index);
      if (a !== null && !a.trimEnd().endsWith('/')) depth += 1;
    }
  }
  return ''; // unclosed — nothing renders
}

function collectAffiliateLinkTags(text) {
  // Astro-parity COUNTING view: code and comments never render, so an
  // <AffiliateLink> inside a fenced example is not a component (it would
  // force affiliate_review and withhold auto-merge on an affiliate-free
  // post); expressions stay ({cond && <AffiliateLink/>} renders) but a tag
  // spelled inside an expression STRING is text and never counts. The
  // masks are length-preserving, so tag.start offsets stay valid against
  // the caller's original text. Channel stripping
  // (containsAffiliateMaterial) deliberately keeps the raw scan.
  // Product/placement are the RAW literal values — no trimming: the astro
  // contract validates the exact string, so " rain-gauge " must fail
  // closed here (registry miss), never validate normalized.
  // DIRECT position scan (case-sensitive, astro tagsNamed parity) rather
  // than eachTag: a tag nested inside another component's prop expression
  // (<InlineCTA description={<AffiliateLink …/>} />) RENDERS and must be
  // counted — eachTag consumes the outer tag whole and never yields it,
  // which let a refresh add a product with no park (Codex #3646 r20 P1).
  // strView blanks expression strings AND quoted attr display text, so
  // neither counts; attr-expression JSX survives it.
  const tags = [];
  const masked = blankNonRenderedMarkdown(String(text || ''));
  const strView = blankExpressionStringLiterals(masked);
  const re = /<AffiliateLink(?=[\s/>])/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    if (strView[m.index] === ' ') continue; // string/attr display text
    const attrs = tagAttrsAt(masked, m.index);
    if (attrs === null) { tags.push({ start: m.index, attrs: '', productId: null, placement: null, text: '', emptyText: true }); continue; }
    const productId = literalAttribute(attrs, 'product');
    const placement = literalAttribute(attrs, 'placement');
    const text = affiliateLinkVisibleText(masked, strView, m.index, attrs);
    tags.push({ start: m.index, attrs, productId: productId || null, placement: placement || null, text, emptyText: !text });
  }
  return tags;
}

// Distinct product ids referenced by <AffiliateLink> tags in a body — the
// runner uses this to force the affiliate_review park and to name the
// products (with risk class) in the reviewer notes.
function affiliateProductIdsIn(text) {
  return [...new Set(collectAffiliateLinkTags(text).map((t) => t.productId || '(invalid)'))];
}

function affiliateTagCountsByProduct(text) {
  const counts = new Map();
  for (const t of collectAffiliateLinkTags(text)) {
    const key = t.productId || '(invalid)';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

// A Markdown IMAGE renders an <img>, never a link — blank each image span
// (length-preserving) via THE balanced walker: a flat /!\[[^\]]*\]/ regex
// stops at a nested label's inner `]` (![Request [a quote]](/quote/)) and
// leaves `](/quote/)` residue for the destination collector to
// false-match. A malformed image blanks to where scanning stopped — an
// image can never be the CTA, so over-blanking is the safe direction.
function blankMarkdownImages(text) {
  const out = String(text || '').split('');
  for (const span of eachMarkdownLink(text)) {
    if (!span.isImage) continue;
    for (let t = span.start; t <= span.end && t < out.length; t += 1) if (out[t] !== '\n') out[t] = ' ';
  }
  return out.join('');
}

// Balanced blank of every element whose class/className is STATICALLY
// hidden (hidden/invisible/sr-only with no viewport-breakpoint override —
// quoted literal or escape-free static string expression), mirroring the
// vendored astro predicate: a CTA a reader cannot see is no CTA
// (Codex #3646 r27 P1). Length-preserving; dynamic classes stay visible
// (historic posture); tag walking is expression-string-safe.
// True when an element's class/className is STATICALLY hidden at every
// viewport (hidden/invisible/sr-only with no breakpoint display utility or
// visibility RESET such as md:not-sr-only / md:visible — Codex #508 r5), or
// a wrapper SPREAD makes visibility unprovable (fail closed, astro parity;
// Codex #3646 r28). Shared by the balanced blanker and the AffiliateLink
// child check (Codex #3646 r38).
function staticallyHiddenAttrs(attrs) {
  if (hasAttrSpreadAfter(attrs)) return true;
  let cls = null;
  for (const a of eachJsxAttr(attrs)) {
    const n = a.name.toLowerCase();
    if (n !== 'class' && n !== 'classname') continue;
    cls = a.literal !== null ? a.literal : staticStringOfExpr(a.expr);
  }
  if (cls === null) return false;
  return classListStaticallyHidden(cls);
}
// A class list hides at EVERY viewport when any hiding utility present
// lacks the breakpoint reset that undoes ITS property (astro parity,
// Codex #508 r5/r6): `hidden` (display) ↔ md:block/flex/…; `invisible`
// (visibility) ↔ md:visible; `sr-only` ↔ md:not-sr-only. Only VIEWPORT
// breakpoints prove responsive visibility.
// An IMPORTANT hide (Tailwind 4 `hidden!`, Tailwind 3 `!hidden`) is
// undone only by an important reset (Codex #508 r8).
const HIDING_UTILITY_RESETS = [
  ['hidden', 'block|flex|grid|inline|inline-block|inline-flex|table|contents|list-item'],
  ['invisible', 'visible'],
  ['sr-only', 'not-sr-only'],
];
function classListStaticallyHidden(cls) {
  return HIDING_UTILITY_RESETS.some(([hide, resets]) => {
    const h = new RegExp(`(?:^|\\s)(!?)${hide}(!?)(?=\\s|$)`).exec(cls);
    if (!h) return false;
    const reset = new RegExp(`(?:^|\\s)(?:sm|md|lg|xl|2xl):(!?)(?:${resets})(!?)(?=\\s|$)`).exec(cls);
    if (!reset) return true;
    return Boolean(h[1] || h[2]) && !(reset[1] || reset[2]);
  });
}
function blankStaticHiddenClassElements(text) {
  const s = String(text || '');
  const out = s.split('');
  const balanceSrc = blankExpressionStringLiterals(s);
  const openRe = /<([A-Za-z][\w-]*)\b/g;
  let m;
  while ((m = openRe.exec(balanceSrc)) !== null) {
    const name = m[1];
    const attrs = tagAttrsAt(s, m.index);
    if (attrs === null || /\/\s*$/.test(attrs)) continue;
    if (!staticallyHiddenAttrs(attrs)) continue;
    const tagRe = new RegExp('<(\\/?)' + name + '\\b', 'gi');
    tagRe.lastIndex = m.index + 1 + name.length + attrs.length + 1;
    let depth = 1; let t; let closeEnd = -1;
    while ((t = tagRe.exec(balanceSrc)) !== null) {
      if (t[1] === '/') { depth -= 1; if (depth === 0) { const gt = balanceSrc.indexOf('>', t.index); closeEnd = gt === -1 ? balanceSrc.length - 1 : gt; break; } }
      else { const a2 = tagAttrsAt(s, t.index); if (a2 !== null && !/\/\s*$/.test(a2)) depth += 1; }
    }
    if (closeEnd === -1) continue;
    for (let k = m.index; k <= closeEnd; k += 1) if (out[k] !== '\n') out[k] = ' ';
    openRe.lastIndex = closeEnd + 1;
  }
  return out.join('');
}

// True when the body already carries a Waves service CTA — an allowlisted
// CTA route or a real /{service}-{city}-fl/ page (validated against the
// published-city set, same as internalRouteFinding).
function hasServiceCtaLink(body) {
  // Mirrors the astro publish gate (validateAffiliateUsage): the CTA must
  // appear BEFORE the first <AffiliateLink>, and a rendered <InlineCTA>
  // counts (Codex PR3 r1 P1). Only RENDERED content counts: comments,
  // code, and definitely-hidden spans are masked first so
  // `{/* [quote](/quote/) */}` cannot satisfy the requirement (Codex r6 P1).
  const text = String(body || '');
  const firstAffiliate = collectAffiliateLinkTags(text)[0];
  // Code and comments are blanked FIRST by the shared fence-aware blanker
  // (a fence-blind comment pass erased real content after a fenced "<!--";
  // Codex #3646 r38). It is NOT length-preserving — leading indentation
  // and blockquote prefixes are stripped — so the prefix is cut on ITS
  // coordinates, where collectAffiliateLinkTags measured tag.start.
  const masked = blankNonRenderedMarkdown(text);
  const prefix = firstAffiliate ? masked.slice(0, firstAffiliate.start) : masked;
  // A Markdown IMAGE (![alt](/quote/)) renders an <img>, not a link — mask
  // images and raw <img> tags before collecting destinations.
  // Reference DEFINITIONS ([cta]: /quote/) render nothing — blanked too, so
  // an unused definition can't satisfy the rule (a reference-style link
  // whose definition is blanked simply has no destination: fail closed).
  // MDX expressions are blanked from the structural view too (parity with
  // the astro validator): {true && <InlineCTA/>} can only render a
  // component, never a Markdown CTA, and must not satisfy the rule.
  // Static-hidden-class blanking runs FIRST: it must read attr
  // expressions ({'sr-only'}) before blankExpressions erases them.
  // The definitely-hidden walk runs BEFORE blankExpressions: open={false}
  // and hidden={false} are values it must read (Codex #3646 r36); tags are
  // located on the expression-string-blanked view so a quoted tag inside
  // an expression never opens a phantom container.
  const ctaBase = blankStaticHiddenClassElements(prefix);
  const rendered = blankMarkdownImages(blankLinkDefinitionsAndTitles(blankExpressions(blankDefinitelyHiddenContent(ctaBase, blankExpressionStringLiterals(ctaBase, { attrValues: false })))))
    .replace(/<img\b[^>]*>/gi, (m) => ' '.repeat(m.length));
  // Attr-masked view: link- or tag-shaped text inside a JSX attribute
  // (title="[q](/quote/)", title="<InlineCTA />") renders nothing — the
  // Markdown scan runs on it, and the component scan position-checks
  // against it (astro p3 parity; attrs still read from `rendered`).
  const attrMasked = maskJsxAttrQuotes(rendered);
  for (const tag of eachTag(rendered)) {
    // CASE-SENSITIVE (astro tagsNamed parity): MDX mounts <InlineCTA>,
    // never <inlinecta> — a lowercase spelling renders an inert element.
    if (tag.isClose || tag.name !== 'inlinecta' || !isExactTagAt(rendered, tag.start, 'InlineCTA')) continue;
    if (attrMasked[tag.start] === ' ') continue; // attr-quoted tag text
    // An InlineCTA counts only when it leads to a Waves service route: no
    // ctaHref (the component defaults to the quote page) or a quoted
    // literal service route. A dynamic or non-service destination is not
    // the required CTA, and a spread can override the destination at
    // render time (fail closed — astro hasInlineCtaService parity).
    if (hasAttrSpreadAfter(tag.attrs)) continue;
    if (!/\bctaHref\s*=/.test(tag.attrs)) return true;
    const href = literalAttribute(tag.attrs, 'ctaHref');
    if (href && isServiceCtaHref(href)) return true;
  }
  // REAL Markdown-link destinations only, judged RAW by the astro
  // classifier (markdownLinkDests parity): no path normalization (the
  // astro gate takes `/quote` literally and rejects it), no raw <a href>
  // shapes (they satisfy no astro rule), no escaped openers (\[q](/quote/)
  // renders literal text — eachMarkdownLink deliberately still scans those
  // for the citation rules, so the escape check lives here), and the
  // CommonMark destination (bare or <>-wrapped) split from any title.
  for (const span of eachMarkdownLink(attrMasked)) {
    if (span.kind !== 'inline' || span.isImage) continue;
    if (backslashRunBefore(attrMasked, span.labelStart) % 2 === 1) continue;
    // [](/quote/) renders an EMPTY anchor — no visible funnel, no CTA
    // (astro parity, Codex #3646 r21 P1).
    if (!attrMasked.slice(span.labelStart + 1, span.labelEnd).trim()) continue;
    const inner = attrMasked.slice(span.destStart, span.destEnd + 1).trim();
    const dm = /^<([^<>\n]*)>|^(\S+)/.exec(inner);
    // Only a valid quoted/parenthesized TITLE may follow the destination —
    // [q](/quote/ garbage) renders no anchor at all (astro parity).
    if (dm) {
      const rest = inner.slice(dm[0].length).trim();
      if (rest && !/^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))$/.test(rest)) continue;
    }
    // Angle-bracket destinations keep INTERNAL whitespace (CommonMark:
    // </quote/ > renders /quote/%20, not the service route) — only the
    // syntax whitespace outside <…> is trimmed.
    const dest = dm ? (dm[1] !== undefined ? dm[1] : dm[2]) : '';
    if (dest && isServiceCtaHref(dest)) return true;
  }
  return false;
}

// InlineCTA writes ctaHref straight into an anchor and is allowlisted for
// EVERY blog draft, affiliate or not — an invalid destination would only
// surface at the astro publish gate AFTER a full generation spend (and a
// javascript: destination is a link-safety issue besides). Mirrors the
// vendored component contract (packages/blog-schema/schema.ts InlineCTA):
// optional ctaHref must be a single quoted literal that is a well-formed
// root-relative path (no dot segments) or an https URL; a spread can
// override the destination at render time, so it never validates.
// Code and comments never render; expressions CAN render a component, so
// they stay visible (parity with the astro validator's unmasked view).
const INLINE_CTA_ROOT_RELATIVE_RE = /^\/(?!\/)[A-Za-z0-9._~\-/]*(?:[?#][A-Za-z0-9._~\-/?#=&%+]*)?$/;
// The COMPLETE vendored InlineCTA prop contract (packages/blog-schema
// componentPropSchemas.InlineCTA): exactly these props (case-sensitive —
// JSX), tel a phone-shaped literal. An unknown or invalid prop is rejected
// by the astro publish gate after a full generation spend, so it blocks
// here first (Codex #3646 r16 P1).
const INLINE_CTA_PROP_NAMES = Object.freeze(new Set(['headline', 'description', 'ctaLabel', 'ctaHref', 'phone', 'tel', 'eyebrow']));
// At least 7 digits — '-------' is a truthy non-number (Codex #3646 r31).
const INLINE_CTA_TEL_RE = /^(?:tel:)?\+?(?=(?:\D*\d){7})[\d\-().\s]{7,20}$/;
// The real string value of a STATIC quoted string expression
// ({'x'} / {"x"}) — null for anything else. tel={'not-a-phone'} carries a
// value the schemas must see (astro parseJsxProps parity, Codex #3646 r23).
// Standard JS string-escape decoder (astro decodeJsStaticString parity —
// Codex #3646 r26): the schemas judge the RUNTIME value; legacy octal
// stays opaque (null).
function decodeJsStaticString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i];
    if (c !== '\\') { out += c; continue; }
    const n = raw[i + 1];
    i += 1;
    if (n === undefined) return null;
    if (n === 'n') out += '\n';
    else if (n === 't') out += '\t';
    else if (n === 'r') out += '\r';
    else if (n === 'b') out += '\b';
    else if (n === 'f') out += '\f';
    else if (n === 'v') out += '\v';
    else if (n === '0' && !/[0-9]/.test(raw[i + 1] || '')) out += '\0';
    else if (n === 'x') {
      const hex = raw.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16)); i += 2;
    } else if (n === 'u') {
      if (raw[i + 1] === '{') {
        const close = raw.indexOf('}', i + 2);
        const hex = close === -1 ? '' : raw.slice(i + 2, close);
        if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return null;
        const cp = parseInt(hex, 16);
        if (cp > 0x10FFFF) return null; // out-of-range code point — fromCodePoint would THROW and abort the gate (Codex #504 r32)
        out += String.fromCodePoint(cp); i = close;
      } else {
        const hex = raw.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16)); i += 4;
      }
    } else if (/[1-9]/.test(n)) return null; // legacy octal
    else if (n === '\n') { /* line continuation */ }
    else out += n; // identity escape
  }
  return out;
}
// True when a template literal's raw text carries an UNESCAPED `${` —
// `\${` is literal text the decoder resolves (Codex #3646 r34).
function hasTemplateInterpolation(raw) {
  for (let k = 0; k < raw.length; k += 1) {
    if (raw[k] === '\\') { k += 1; continue; }
    if (raw[k] === '$' && raw[k + 1] === '{') return true;
  }
  return false;
}
// A top-level interpolation-free template literal (tel={`…`}) is a static
// string like the quoted forms (Codex #3646 r37); `${` keeps it opaque.
function staticStringOfExpr(expr) {
  const m = /^\{\s*'((?:[^'\\]|\\.)*)'\s*\}$|^\{\s*"((?:[^"\\]|\\.)*)"\s*\}$|^\{\s*`((?:[^`\\]|\\.)*)`\s*\}$/.exec(String(expr || ''));
  if (!m) return null;
  if (m[3] !== undefined && hasTemplateInterpolation(m[3])) return null;
  return decodeJsStaticString(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
}

// Every attribute name with its quoted-literal value (null when
// expression-valued/unquoted) and its RAW expression text — a balanced
// walk via the shared lexer, so nested-brace expressions
// (headline={{"x":"y"}}) are consumed whole instead of desyncing a flat
// regex and hiding the prop from validation (Codex #3646 r18 P1).
function eachJsxAttr(attrs) {
  const s = String(attrs || '');
  const out = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /[\s/]/.test(s[i])) i += 1;
    if (s[i] === '{') {
      // A spread ({...expr}) at attribute position — consume it whole so
      // attrs AFTER it are still walked (the spread itself is rejected by
      // each component's hasAttrSpreadAfter check).
      const e = closeOfExpressionAt(s, i);
      if (e < 0) break;
      i = e + 1; continue;
    }
    const nm = /^[^\s=/>"'{}]+/.exec(s.slice(i));
    if (!nm) break;
    const name = nm[0];
    i += name.length;
    let k = i;
    while (k < s.length && /\s/.test(s[k])) k += 1;
    if (s[k] !== '=') { out.push({ name, literal: null, expr: null }); i = k; continue; }
    k += 1;
    while (k < s.length && /\s/.test(s[k])) k += 1;
    const c = s[k];
    if (c === '"' || c === "'") {
      let j = k + 1;
      while (j < s.length && s[j] !== c) j += 1;
      out.push({ name, literal: s.slice(k + 1, j), expr: null });
      i = j + 1; continue;
    }
    if (c === '{') {
      const e = closeOfExpressionAt(s, k);
      out.push({ name, literal: null, expr: e > 0 ? s.slice(k, e + 1) : s.slice(k) });
      if (e < 0) break;
      i = e + 1; continue;
    }
    const um = /^[^\s"'{}>]+/.exec(s.slice(k));
    out.push({ name, literal: null, expr: null });
    i = k + (um ? um[0].length : 1);
  }
  return out;
}
function inlineCtaHrefValid(v) {
  if (INLINE_CTA_ROOT_RELATIVE_RE.test(v) && !/(^|\/)\.\.(\/|$)/.test(v)) return true;
  if (!/^https:\/\//i.test(v)) return false;
  try { const u = new URL(v); return u.protocol === 'https:' && !!u.hostname && !/[\s"'<>]/.test(v); } catch { return false; }
}
function inlineCtaContractFinding(body) {
  const text = blankNonRenderedMarkdown(String(body || ''));
  // {'<InlineCTA ctaHref={dynamic} />'} is rendered TEXT — a tag whose
  // opener sits inside an expression string never validates (astro
  // contract-loop parity; Codex #3646 r11 P1).
  const strView = blankExpressionStringLiterals(text);
  const attrView = maskJsxAttrQuotes(text);
  // DIRECT position scan (astro parity): a component nested in another
  // component's prop expression (description={<InlineCTA …/>}) renders and
  // must validate — eachTag consumes the outer tag whole (Codex #3646 r22).
  const ctaRe = /<InlineCTA(?=[\s/>])/g;
  let ctaM;
  while ((ctaM = ctaRe.exec(text)) !== null) {
    if (strView[ctaM.index] === ' ' || attrView[ctaM.index] === ' ') continue;
    const tag = { start: ctaM.index, attrs: tagAttrsAt(text, ctaM.index) };
    if (tag.attrs === null) {
      // An unterminated invocation breaks the downstream MDX build — never
      // a clean draft (Codex #3646 r25 P1).
      return finding('P0', 'INVALID_INLINECTA_PROPS', 'Draft contains an unterminated <InlineCTA (no closing \'>\') — malformed MDX fails the astro build.');
    }
    if (hasAttrSpreadAfter(tag.attrs)) {
      return finding('P0', 'INVALID_INLINECTA_DESTINATION', 'Draft contains an <InlineCTA> carrying a JSX spread ({...}) — a spread can override the destination at render time, so the CTA cannot be validated.');
    }
    // The FULL vendored prop contract, not just ctaHref: unknown props and
    // an invalid literal tel are astro publish blockers (Codex #3646 r16).
    for (const { name, literal, expr } of eachJsxAttr(tag.attrs)) {
      if (!INLINE_CTA_PROP_NAMES.has(name)) {
        return finding('P0', 'INVALID_INLINECTA_PROPS', `Draft contains an <InlineCTA> with unknown prop "${name}" — the component accepts only ${[...INLINE_CTA_PROP_NAMES].join(', ')}; the astro publish gate rejects unknown props.`);
      }
      // Every InlineCTA prop is a STRING schema — a simple-literal or
      // JSON-container expression ({false}, {42}, {null}, {[…]}, {{…}}) is
      // parsed by the astro prop validator and rejected against it
      // (Codex #3646 r17 P1); opaque expressions ({someVar}) stay
      // unvalidated there, so they pass here too.
      if (literal === null && expr === null) {
        // JSX shorthand (<InlineCTA tel />) passes {true} — never a string.
        return finding('P0', 'INVALID_INLINECTA_PROPS', `Draft contains a bare <InlineCTA ${name}> shorthand — JSX passes {true}, which never satisfies the component's string prop schema; use a quoted literal.`);
      }
      if (literal === null && expr && /^\{\s*(?:true|false|null|undefined|-?\d|\[|\{)/.test(expr)) {
        return finding('P0', 'INVALID_INLINECTA_PROPS', `Draft contains an <InlineCTA ${name}=${expr}> — a boolean/number/null/container expression never satisfies the component's string prop schema; use a quoted literal.`);
      }
      // A STATIC string expression carries a real value the schema sees.
      const staticVal = literal !== null ? literal : staticStringOfExpr(expr);
      if (name === 'tel' && staticVal !== null && !INLINE_CTA_TEL_RE.test(staticVal)) {
        return finding('P0', 'INVALID_INLINECTA_PROPS', `Draft contains an <InlineCTA tel="${staticVal}"> that is not a phone number (optionally tel:-prefixed) — the astro publish gate rejects it.`);
      }
      if (name === 'tel' && staticVal !== null) {
        // The prop renders a tap-to-call target — the same owned-number
        // rule as a tel: link applies whether or not the value carries the
        // tel: prefix (Codex #3646 r40): dialable shape, then isWavesPhone.
        const digits = staticVal.replace(/^tel:/i, '').replace(/\D/g, '');
        const dialableShape = digits.length === 10 || (digits.length === 11 && digits[0] === '1');
        const { isWavesPhone } = require('./waves-phones');
        if (!dialableShape || !isWavesPhone(digits)) {
          return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains an <InlineCTA tel="${staticVal}"> that is not a Waves phone number — tap-to-call targets may only dial the business's own lines.`);
        }
      }
    }
    if (!/\bctaHref\s*=/.test(maskAttrRegions(tag.attrs))) continue; // no ctaHref: the component defaults to the quote page
    const href = literalAttribute(tag.attrs, 'ctaHref');
    if (href === null) {
      return finding('P0', 'INVALID_INLINECTA_DESTINATION', 'Draft contains an <InlineCTA ctaHref> that is not a single quoted literal — expression-valued or duplicated destinations cannot be validated.');
    }
    if (!inlineCtaHrefValid(href)) {
      return finding('P0', 'INVALID_INLINECTA_DESTINATION', `Draft contains an <InlineCTA ctaHref="${href}"> that is not a well-formed root-relative path (no dot segments) or https URL — the astro publish gate rejects it (and executable schemes never ship).`);
    }
  }
  return null;
}

// The vendored SpiderIdBoard prop contract (componentPropSchemas.
// SpiderIdBoard): only these props; title/eyebrow non-empty strings;
// species (optional) a JSON array of shaped records. Astro validates
// string literals, simple literal expressions, and JSON-shaped container
// expressions — opaque expressions stay unvalidated there and pass here
// too (Codex #3646 r18 P1: the newly cataloged component shipped with no
// portal-side prop contract).
const SPIDER_ID_BOARD_PROP_NAMES = Object.freeze(new Set(['title', 'eyebrow', 'species', 'footnote', 'caption']));
const SPIDER_RISKS = new Set(['beneficial', 'nuisance', 'medical']);
const SPIDER_GLYPHS = new Set(['orb', 'tangle', 'crevice', 'hunter']);
// JSX authoring is JS, not strict JSON — tolerate single-quoted strings
// and trailing commas the way the astro static parser does (Codex #3646
// r24 P1): convert single-quoted spans, drop trailing commas, then
// JSON.parse. undefined = not statically parseable (opaque; astro leaves
// those unvalidated too).
const UNDEFINED_SENTINEL = '\u0000undefined';
function resolveUndefinedSentinels(v) {
  if (Array.isArray(v)) return v.map((x) => (x === UNDEFINED_SENTINEL ? undefined : resolveUndefinedSentinels(x)));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (x !== UNDEFINED_SENTINEL) out[k] = resolveUndefinedSentinels(x);
    return out;
  }
  return v;
}
function tolerantStaticJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return undefined;
  try { return { value: JSON.parse(trimmed) }; } catch (_) { /* try JS-flavored */ }
  try {
    let out = '';
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === '"') {
        // Double-quoted spans ALSO decode with JS escape semantics —
        // an identity escape ("x\\q" → xq) is valid JSX but invalid
        // JSON, and preserving it made the whole prop opaque
        // (Codex #3646 r30).
        let j = i + 1; let rawInner = '';
        while (j < trimmed.length && trimmed[j] !== '"') {
          if (trimmed[j] === '\\') { rawInner += trimmed[j] + (trimmed[j + 1] || ''); j += 2; continue; }
          rawInner += trimmed[j]; j += 1;
        }
        const decodedInner = decodeJsStaticString(rawInner);
        if (decodedInner === null) return undefined; // unsupported escape — opaque
        out += JSON.stringify(decodedInner);
        i = j;
      } else if (ch === '`') {
        // Interpolation-free template literals are static strings too
        // (Codex #3646 r31) — decoded like the quoted forms; `${`
        // makes the whole prop opaque.
        let j = i + 1; let rawInner = '';
        while (j < trimmed.length && trimmed[j] !== '`') {
          if (trimmed[j] === '\\') { rawInner += trimmed[j] + (trimmed[j + 1] || ''); j += 2; continue; }
          rawInner += trimmed[j]; j += 1;
        }
        if (hasTemplateInterpolation(rawInner)) return undefined;
        const decodedInner = decodeJsStaticString(rawInner);
        if (decodedInner === null) return undefined;
        out += JSON.stringify(decodedInner);
        i = j;
      } else if (ch === "'") {
        // Single-quoted spans decode with REAL JS escape semantics —
        // identity-stripping validated a value JS never produces
        // ('\\beneficial' runs as backspace+eneficial; Codex #3646 r29).
        let j = i + 1; let rawInner = '';
        while (j < trimmed.length && trimmed[j] !== "'") {
          if (trimmed[j] === '\\') { rawInner += trimmed[j] + (trimmed[j + 1] || ''); j += 2; continue; }
          rawInner += trimmed[j]; j += 1;
        }
        const decodedInner = decodeJsStaticString(rawInner);
        if (decodedInner === null) return undefined; // unsupported escape — the prop stays opaque
        out += JSON.stringify(decodedInner);
        i = j;
      } else if (ch === '/' && (trimmed[i + 1] === '*' || trimmed[i + 1] === '/')) {
        // JS comments between static values are lexer-legal and render
        // nothing — skipped so they never poison the JSON parse into
        // "opaque", which left an invalid risk unvalidated (Codex #3646
        // r33). An unterminated block comment is a build error upstream;
        // the prop stays opaque.
        if (trimmed[i + 1] === '*') {
          const end = trimmed.indexOf('*/', i + 2);
          if (end === -1) return undefined;
          i = end + 1;
        } else {
          const nl = trimmed.indexOf('\n', i + 2);
          i = nl === -1 ? trimmed.length : nl;
        }
      } else {
        out += ch;
      }
    }
    // Identifier keys become quoted JSON keys — OUTSIDE string spans only
    // (astro segmenter parity, Codex #3646 r27): key-shaped prose inside a
    // value ({foo: bar} in a name) is never rewritten. Trailing commas
    // dropped the same way.
    const segs = [];
    let seg = '';
    let inStr = false;
    for (let k = 0; k < out.length; k += 1) {
      const ch2 = out[k];
      if (inStr) {
        seg += ch2;
        if (ch2 === '\\') { seg += out[k + 1] || ''; k += 1; continue; }
        if (ch2 === '"') { inStr = false; segs.push(seg); seg = ''; }
        continue;
      }
      if (ch2 === '"') { segs.push(seg); seg = ch2; inStr = true; continue; }
      seg += ch2;
    }
    segs.push(seg);
    // A statically computed STRING key ({['name']: 'x'}) is the plain key
    // (Codex #3646 r40): drop the brackets around a string segment that
    // sits between "{ [" / ", [" and "] :". Numeric computed keys resolve
    // in the keyed pass below; anything else stays opaque.
    for (let q = 0; q + 2 < segs.length; q += 1) {
      if (segs[q + 1].startsWith('"') && /[{,]\s*\[\s*$/.test(segs[q]) && /^\s*\]\s*:/.test(segs[q + 2])) {
        segs[q] = segs[q].replace(/\[\s*$/, '');
        segs[q + 2] = segs[q + 2].replace(/^\s*\]/, '');
      }
    }
    // A bare `undefined` VALUE is legal JS ({glyph: undefined}) but not
    // JSON — carried through as a sentinel and resolved with JS semantics
    // (an object property with an undefined value is ABSENT; an array slot
    // stays undefined) so the container is still validated (Codex #3646 r38).
    // An array ELISION ([, x]) is an undefined slot too (Codex #3646 r39);
    // a trailing comma is not.
    const keyed = segs.map((sgm) => (sgm.startsWith('"') ? sgm : sgm.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":').replace(/([{,]\s*)\[\s*(\d+)\s*\]\s*:/g, '$1"$2":').replace(/([:\[,]\s*)undefined(?=\s*[,\]}])/g, '$1"\\u0000undefined"').replace(/([\[,])(\s*)(?=,)/g, '$1$2"\\u0000undefined"').replace(/,\s*([\]}])/g, '$1'))).join('');
    return { value: resolveUndefinedSentinels(JSON.parse(keyed)) };
  } catch (_) { return undefined; }
}

// Extract only statically authored props that the approved Astro blog
// components render as reader-facing copy. Destinations, CSS/config props,
// and dynamic expressions stay opaque. Prefix every value so prop text that
// looks like Markdown cannot fabricate headings or list structure for a
// downstream rendered-text check.
const MDX_DISPLAY_SCALARS = Object.freeze({
  appphone: ['caption'],
  bottomlinebox: ['verdict', 'recommendation'],
  honestrejection: ['audience', 'reason'],
  inlinecta: ['headline', 'description', 'ctaLabel', 'phone', 'eyebrow'],
  pestevidencegrid: ['title', 'caption'],
  homezonemap: ['title', 'caption'],
  seasonalpressurechart: ['title', 'caption', 'eyebrow', 'legendNormal', 'legendPeak', 'peakSummary'],
  spideridboard: ['title', 'eyebrow', 'footnote', 'caption'],
  comparisontable: ['caption'],
});
const MDX_DISPLAY_COLLECTIONS = Object.freeze({
  pestevidencegrid: { items: ['label', 'note'] },
  homezonemap: { zones: ['label', 'note'] },
  seasonalpressurechart: { seasons: ['name', 'months', 'level', 'note'] },
  spideridboard: { species: ['name', 'sciName', 'where', 'hunt', 'eggSac', 'source.label'] },
});
const MDX_DISPLAY_COMPONENT_NAMES = new Map([
  ['AppPhone', 'appphone'],
  ['BottomLineBox', 'bottomlinebox'],
  ['HonestRejection', 'honestrejection'],
  ['InlineCTA', 'inlinecta'],
  ['PestEvidenceGrid', 'pestevidencegrid'],
  ['HomeZoneMap', 'homezonemap'],
  ['SeasonalPressureChart', 'seasonalpressurechart'],
  ['SpiderIdBoard', 'spideridboard'],
  ['ComparisonTable', 'comparisontable'],
]);

function staticJsxAttrValue(attr) {
  if (attr.literal !== null) return attr.literal;
  const scalar = staticStringOfExpr(attr.expr);
  if (scalar !== null) return scalar;
  if (!attr.expr || !/^\{[\s\S]*\}$/.test(attr.expr)) return undefined;
  return tolerantStaticJson(attr.expr.slice(1, -1))?.value;
}

function nestedDisplayValue(row, path) {
  return path.split('.').reduce((value, key) => (value && typeof value === 'object' ? value[key] : undefined), row);
}

function collectionDisplayValues(tagName, props) {
  const values = [];
  for (const [prop, fields] of Object.entries(MDX_DISPLAY_COLLECTIONS[tagName] || {})) {
    const rows = props.get(prop);
    if (!Array.isArray(rows)) continue;
    for (const row of rows) values.push(...fields.map((field) => nestedDisplayValue(row, field)));
  }
  return values;
}

function comparisonDisplayValues(props) {
  const columns = props.get('columns');
  const rows = props.get('rows');
  if (!Array.isArray(columns)) return [];
  const values = [...columns];
  const optionCount = Math.max(0, columns.length - 1);
  if (!Array.isArray(rows)) return values;
  for (const row of rows) values.push(row?.label, ...(Array.isArray(row?.values) ? row.values.slice(0, optionCount) : []));
  return values;
}

function componentDisplayValues(tag) {
  const props = new Map(eachJsxAttr(tag.attrs).map((attr) => [attr.name, staticJsxAttrValue(attr)]));
  const values = (MDX_DISPLAY_SCALARS[tag.name] || []).map((prop) => props.get(prop));
  values.push(...collectionDisplayValues(tag.name, props));
  if (tag.name === 'comparisontable') values.push(...comparisonDisplayValues(props));
  return values;
}

function projectMdxDisplayText(text) {
  const source = String(text || '');
  const expressionView = blankExpressions(source);
  const values = [];
  for (const tag of eachTag(expressionView)) {
    if (tag.isClose) continue;
    const opener = /^<([A-Za-z][\w-]*)/.exec(source.slice(tag.start, tag.end + 1));
    const name = MDX_DISPLAY_COMPONENT_NAMES.get(opener?.[1]);
    if (!name) continue;
    const attrsStart = tag.start + opener[0].length;
    values.push(...componentDisplayValues({ ...tag, name, attrs: source.slice(attrsStart, tag.end) }));
  }
  return values.filter((value) => typeof value === 'string' && value.trim())
    .map((value) => `Component display text: ${value.replace(/\s+/g, ' ').trim()}`)
    .join('\n');
}

function spiderSpeciesRowsValid(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return false;
  for (const r of rows) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
    for (const f of ['name', 'where', 'hunt', 'eggSac']) if (typeof r[f] !== 'string' || !r[f]) return false;
    if (!SPIDER_RISKS.has(r.risk)) return false;
    if (r.sciName !== undefined && (typeof r.sciName !== 'string' || !r.sciName)) return false;
    if (r.glyph !== undefined && !SPIDER_GLYPHS.has(r.glyph)) return false;
    if (r.source !== undefined) {
      const src = r.source;
      if (!src || typeof src !== 'object' || Array.isArray(src)) return false;
      if (typeof src.label !== 'string' || !src.label) return false;
      if (typeof src.url !== 'string' || !/^https:\/\//i.test(src.url)) return false;
      try { void new URL(src.url); } catch { return false; }
    }
  }
  return true;
}
function spiderIdBoardContractFinding(body) {
  const text = blankNonRenderedMarkdown(String(body || ''));
  const strView = blankExpressionStringLiterals(text);
  const attrView = maskJsxAttrQuotes(text);
  // Direct position scan — nested invocations validate (Codex #3646 r22).
  const sibRe = /<SpiderIdBoard(?=[\s/>])/g;
  let sibM;
  while ((sibM = sibRe.exec(text)) !== null) {
    if (strView[sibM.index] === ' ' || attrView[sibM.index] === ' ') continue;
    const tag = { start: sibM.index, attrs: tagAttrsAt(text, sibM.index) };
    if (tag.attrs === null) {
      return finding('P0', 'INVALID_SPIDERIDBOARD_PROPS', 'Draft contains an unterminated <SpiderIdBoard (no closing \'>\') — malformed MDX fails the astro build.');
    }
    if (hasAttrSpreadAfter(tag.attrs)) {
      return finding('P0', 'INVALID_SPIDERIDBOARD_PROPS', 'Draft contains a <SpiderIdBoard> carrying a JSX spread ({...}) — its props cannot be validated against the schema.');
    }
    for (const { name, literal, expr } of eachJsxAttr(tag.attrs)) {
      if (!SPIDER_ID_BOARD_PROP_NAMES.has(name)) {
        return finding('P0', 'INVALID_SPIDERIDBOARD_PROPS', `Draft contains a <SpiderIdBoard> with unknown prop "${name}" — the component accepts only ${[...SPIDER_ID_BOARD_PROP_NAMES].join(', ')}; the astro publish gate rejects unknown props.`);
      }
      if (name === 'species') {
        if (literal === null && expr === null) {
          // JSX shorthand (<SpiderIdBoard species />) passes {true} —
          // never the required array shape (Codex #3646 r21 P1).
          return finding('P0', 'INVALID_SPIDERIDBOARD_PROPS', 'Draft contains a bare <SpiderIdBoard species> shorthand — JSX passes {true}, which never satisfies the species array schema.');
        }
        if (literal !== null || staticStringOfExpr(expr) !== null) {
          return finding('P0', 'INVALID_SPIDERIDBOARD_PROPS', 'Draft contains a <SpiderIdBoard species> string — species must be a JSON array expression of shaped records (name, risk, where, hunt, eggSac; optional sciName, glyph, source{label, https url}).');
        }
        if (expr && /^\{\s*(?:true|false|null|undefined|-?\d)/.test(expr)) {
          return finding('P0', 'INVALID_SPIDERIDBOARD_PROPS', `Draft contains a <SpiderIdBoard species=${expr}> — a scalar literal never satisfies the species array schema.`);
        }
        if (expr) {
          const parsedRes = tolerantStaticJson(expr.slice(1, -1));
          const jsonish = parsedRes !== undefined;
          const parsed = jsonish ? parsedRes.value : undefined;
          if (jsonish && !spiderSpeciesRowsValid(parsed)) {
            return finding('P0', 'INVALID_SPIDERIDBOARD_PROPS', 'Draft contains a <SpiderIdBoard species={…}> whose value does not validate: a non-empty JSON array of records with name/risk (beneficial|nuisance|medical)/where/hunt/eggSac (optional sciName, glyph orb|tangle|crevice|hunter, source{label, https url}) — the astro publish gate rejects it.');
          }
        }
      } else {
        const staticVal = literal !== null ? literal : staticStringOfExpr(expr);
        if (staticVal !== null && (name === 'title' || name === 'eyebrow') && !staticVal) {
          return finding('P0', 'INVALID_SPIDERIDBOARD_PROPS', `Draft contains a <SpiderIdBoard ${name}=""> — the schema requires a non-empty string.`);
        }
        if (literal === null && expr === null) {
          return finding('P0', 'INVALID_SPIDERIDBOARD_PROPS', `Draft contains a bare <SpiderIdBoard ${name}> shorthand — JSX passes {true}, which never satisfies the string prop schema.`);
        }
        if (literal === null && expr && /^\{\s*(?:true|false|null|undefined|-?\d|\[|\{)/.test(expr)) {
          return finding('P0', 'INVALID_SPIDERIDBOARD_PROPS', `Draft contains a <SpiderIdBoard ${name}=${expr}> — a non-string literal expression never satisfies the string prop schema.`);
        }
      }
    }
  }
  return null;
}

// All affiliate policy findings for a draft — an ARRAY (several can apply,
// and review/redraft needs each named). Deduped per (code, product).
// `allowedProducts` (optional): the operator brief's affiliate_products —
// when present, the ONLY products the draft may link, each at its bound
// placement and anchor text (pre-push Codex P1 on #3752: the registry check
// alone let the writer swap in any other active product).
function affiliateComponentFindings(body, editableMeta, frontmatter, { targetIsBlog = false, isRefresh = false, priorBody = null, registry = null, allowedProducts = null } = {}) {
  const findings = [];
  const seen = new Set();
  const push = (severity, code, key, message) => {
    const k = `${code}:${key}`;
    if (seen.has(k)) return;
    seen.add(k);
    findings.push(finding(severity, code, message));
  };

  if (collectAffiliateLinkTags(editableMeta).length > 0) {
    push('P0', 'AFFILIATE_LINK_IN_META', '', 'Draft carries an <AffiliateLink> in an editable meta field — affiliate links are body-only; metas stay informational.');
  }
  const tags = collectAffiliateLinkTags(body);
  // A brief that binds affiliate_products binds EACH listed product exactly
  // once — an omitted product (or a link-free draft) silently ships an
  // incomplete pilot post and a repeated one pads the density cap
  // (pre-push Codex P1 on #3752). Checked before the zero-link early return.
  if (Array.isArray(allowedProducts) && allowedProducts.length) {
    const counts = new Map();
    for (const t of tags) if (t.productId) counts.set(t.productId, (counts.get(t.productId) || 0) + 1);
    for (const p of allowedProducts) {
      const id = p && p.product_id;
      if (!id) continue;
      const n = counts.get(id) || 0;
      if (n === 0) push('P0', 'AFFILIATE_PRODUCT_NOT_IN_BRIEF', `${id}:missing`, `Draft omits affiliate product "${id}" which the brief binds — every listed product must be linked exactly once, in the section the brief names.`);
      else if (n > 1) push('P0', 'AFFILIATE_PRODUCT_NOT_IN_BRIEF', `${id}:duplicate`, `Draft links affiliate product "${id}" ${n} times — the brief binds exactly one link per product.`);
    }
  }
  // Disclosure is a BICONDITIONAL, exact-compare on both sides (astro
  // validateAffiliateUsage parity — Codex #3646 r10 P1): the renderer keys
  // the FTC block off disclosure.type === 'affiliate' EXACTLY, and a
  // declared disclosure whose links were removed is an astro publish
  // blocker — catch both here, before publishing or human review.
  const disclosure = frontmatter && typeof frontmatter.disclosure === 'object' && !Array.isArray(frontmatter.disclosure) ? frontmatter.disclosure : {};
  if (tags.length === 0) {
    if (disclosure.type === 'affiliate') {
      push('P0', 'AFFILIATE_DISCLOSURE_WITHOUT_LINKS', '', 'Frontmatter declares disclosure.type "affiliate" but the body carries no <AffiliateLink> — the astro gate blocks the mismatch; remove the disclosure or restore the links.');
    }
    // A refresh that removes the LAST affiliate link is unpublishable: the
    // live frontmatter is FROZEN with disclosure.type affiliate, which the
    // astro biconditional then rejects — and the link-free draft would
    // bypass affiliate_review entirely (Codex #3646 r24 P1).
    if (isRefresh && typeof priorBody === 'string' && priorBody.trim() && collectAffiliateLinkTags(priorBody).length > 0) {
      push('P0', 'AFFILIATE_LINK_REMOVED_ON_REFRESH', '', 'Refresh draft removes every <AffiliateLink> the live body carries — the frozen frontmatter keeps disclosure.type "affiliate", which the astro gate rejects without links; preserve at least one affiliate link or handle the removal through the manual lane (frontmatter edit included).');
    }
    return findings;
  }

  // Exact 'true' at CALL time — the feature-gates `affiliateLinks` entry
  // documents the flag; reading the env here (reserviceReportCopy pattern)
  // keeps flips/tests immediate and keeps '1'/'on' dark (Codex r4 P1).
  const gateOn = process.env.GATE_AFFILIATE_LINKS === 'true';
  // `registry` (optional) overrides the vendored copy — the merge-time belt
  // injects the LIVE astro registry.json so an astro-only row change is
  // honored before any portal sync/deploy (Codex #3646 r15 P1).
  const index = (targetIsBlog && gateOn) ? affiliateRegistryModule().productIndex(registry ? { registry } : undefined) : new Map();
  // EXACT value (astro parity): the frontmatter enum and the registry
  // eligibility compare raw — \" Protocol \" is not \"protocol\" (Codex #3646 r19).
  const postType = typeof frontmatter?.post_type === 'string' ? frontmatter.post_type : '';

  for (const tag of tags) {
    // EXACTLY product + placement (the vendored AffiliateLink prop schema)
    // — an unknown prop is rejected by the astro prop validator after
    // owner review, so it blocks before the park exists (Codex #3646 r17).
    // A JSX spread can override product/placement at render time and the
    // astro contract rejects it outright (Codex #3646 r19).
    if (hasAttrSpreadAfter(tag.attrs)) {
      push('P0', 'INVALID_AFFILIATELINK_PROPS', '{...}', 'Draft contains an <AffiliateLink> carrying a JSX spread ({...}) — a spread can override product/placement at render time; the astro publish gate rejects it.');
    }
    if (tag.emptyText) {
      push('P0', 'EMPTY_AFFILIATE_LINK_TEXT', tag.productId || '(no-product)', 'Draft contains an <AffiliateLink> with no visible link text (self-closing, empty, comment-only, or unclosed) — the component renders its children as the anchor text, so this ships an empty, unusable product link; the astro publish gate rejects it.');
    }
    if (Array.isArray(allowedProducts) && allowedProducts.length) {
      const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
      const spec = allowedProducts.find((p) => p && p.product_id === tag.productId);
      const allowedIds = allowedProducts.map((p) => p && p.product_id).filter(Boolean).join(', ');
      if (!spec) {
        push('P0', 'AFFILIATE_PRODUCT_NOT_IN_BRIEF', tag.productId || '(no-product)', `Draft links affiliate product "${tag.productId || '(none)'}" which the brief did not authorize — the brief binds exactly: ${allowedIds}; never substitute another product, even an approved one.`);
      } else if (spec.placement && tag.placement !== spec.placement) {
        push('P0', 'AFFILIATE_PRODUCT_NOT_IN_BRIEF', `${tag.productId}:placement`, `Draft links affiliate product "${tag.productId}" with placement "${tag.placement || '(none)'}" — the brief binds placement "${spec.placement}".`);
      } else if (spec.anchor && !tag.emptyText && norm(tag.text) !== norm(spec.anchor)) {
        push('P0', 'AFFILIATE_PRODUCT_NOT_IN_BRIEF', `${tag.productId}:anchor`, `Draft links affiliate product "${tag.productId}" with anchor text "${tag.text.slice(0, 80)}" — the brief binds the anchor "${spec.anchor}" exactly.`);
      }
    }
    for (const { name } of eachJsxAttr(tag.attrs)) {
      if (name !== 'product' && name !== 'placement') {
        push('P0', 'INVALID_AFFILIATELINK_PROPS', name, `Draft contains an <AffiliateLink> with unknown prop "${name}" — the component accepts exactly product and placement; the astro publish gate rejects anything else.`);
      }
    }
    if (!tag.productId) {
      push('P0', 'UNREGISTERED_AFFILIATE_LINK', '(no-product)', 'Draft contains an <AffiliateLink> without a literal product="…" id — the component resolves ONLY registry product ids; never compute, omit, or paste a URL into it.');
      continue;
    }
    const entry = index.get(tag.productId);
    if (!entry) {
      push('P0', 'UNREGISTERED_AFFILIATE_LINK', tag.productId, `Draft references affiliate product "${tag.productId}" which is not an available registry product${!gateOn ? ' (GATE_AFFILIATE_LINKS is off — the lane is dark)' : !targetIsBlog ? ' (affiliate links are blog-lane only)' : ''} — only owner-approved product ids from packages/affiliate-registry may be referenced.`);
      continue;
    }
    if (entry.state === 'prohibited') {
      push('P0', 'PROHIBITED_AFFILIATE_PRODUCT', tag.productId, `Affiliate product "${tag.productId}" is prohibited (${entry.row.risk_class === 'red' ? 'red risk class — restricted-use/professional products are never linked' : 'explicit owner denial record'}) — remove the recommendation.`);
      continue;
    }
    if (entry.state === 'inactive') {
      push('P0', 'INACTIVE_OR_EXPIRED_AFFILIATE_PRODUCT', tag.productId, `Affiliate product "${tag.productId}" is not currently usable (paused, structurally invalid, or missing owner approval) — remove it or reference an active product.`);
      continue;
    }
    if (entry.state === 'stale_label_review') {
      push('P0', 'PESTICIDE_LINK_WITHOUT_CURRENT_LABEL_REVIEW', tag.productId, `Yellow-class product "${tag.productId}" lacks a current manual label review (EPA reg #, label URL, FL registration verification, reviewed within ${affiliateRegistryModule().YELLOW_LABEL_REVIEW_MAX_AGE_DAYS} days) — the owner ruling approving consumer pesticides is CONDITIONAL on that review; re-verify the row before this product can publish.`);
      continue;
    }
    // Page-class eligibility applies to NEW drafts only — a refresh's
    // frontmatter is frozen (often absent here), and the live page's
    // eligibility was decided when it was authored; additions are blocked
    // by AFFILIATE_LINK_ADDED_ON_REFRESH below regardless.
    const allowed = Array.isArray(entry.row.allowed_post_types) ? entry.row.allowed_post_types : [];
    if (!isRefresh && (!postType || !allowed.includes(postType))) {
      push('P0', 'AFFILIATE_LINK_ON_PROTECTED_PAGE', tag.productId, `Affiliate product "${tag.productId}" is not eligible on a "${postType || '(missing post_type)'}" post (its allowed_post_types: ${allowed.join(', ') || 'none'}) — pages that capture local service intent never carry affiliate links; fail closed when the post type is unknown.`);
    }
    // Placement mirrors the astro contract: a quoted literal placement id,
    // inside the row's allowed_placements when the row declares any. The
    // resolver would otherwise silently downgrade the link after the build.
    const allowedPlacements = Array.isArray(entry.row.allowed_placements) ? entry.row.allowed_placements : [];
    if (!tag.placement) {
      push('P0', 'AFFILIATE_PLACEMENT_NOT_ALLOWED', `${tag.productId}:`, `<AffiliateLink product="${tag.productId}"> needs a quoted literal placement="…" id (e.g. primary-rec) — a missing or expression-valued placement cannot be validated.`);
    } else if (!allowedPlacements.length) {
      // A row without a placement allowlist authorizes NO placement (the
      // registry validator requires one; this is the fail-closed backstop).
      push('P0', 'AFFILIATE_PLACEMENT_NOT_ALLOWED', `${tag.productId}:${tag.placement}`, `Affiliate product "${tag.productId}" declares no allowed_placements — no placement is authorized until the registry row lists them.`);
    } else if (!allowedPlacements.includes(tag.placement)) {
      push('P0', 'AFFILIATE_PLACEMENT_NOT_ALLOWED', `${tag.productId}:${tag.placement}`, `Affiliate product "${tag.productId}" does not allow placement "${tag.placement}" (allowed: ${allowedPlacements.join(', ')}).`);
    }
  }

  if (isRefresh) {
    // A refresh may preserve the affiliate links the live body already
    // carries (frontmatter is frozen on refresh, so its live disclosure
    // ships unchanged) but may never ADD one — count-compared per product
    // id, fail closed without the prior body.
    if (typeof priorBody !== 'string' || !priorBody.trim()) {
      push('P0', 'AFFILIATE_LINK_ADDED_ON_REFRESH', '', 'Refresh draft carries an <AffiliateLink> but the live prior body is unavailable, so preserved-vs-added cannot be separated — fail closed.');
    } else {
      const prior = affiliateTagCountsByProduct(priorBody);
      for (const [key, n] of affiliateTagCountsByProduct(body)) {
        if ((prior.get(key) || 0) < n) {
          push('P0', 'AFFILIATE_LINK_ADDED_ON_REFRESH', key, `Refresh draft adds an <AffiliateLink> (product "${key}") the live body does not carry (or carries fewer times) — refreshes preserve affiliate links, only the manual lane adds them (frozen frontmatter cannot carry the disclosure an added link would need).`);
        }
      }
    }
    return findings;
  }

  // New drafts: disclosure, density, and service-CTA placement.
  // EXACT type only — the astro layout keys the rendered disclosure block
  // (and the Amazon Associates statement) off disclosure.type ===
  // 'affiliate' with NO trimming or case folding: "Affiliate" or a
  // whitespace-padded value renders nothing and the astro gate rejects it.
  if (disclosure.type !== 'affiliate') {
    push('P0', 'AFFILIATE_LINK_WITHOUT_DISCLOSURE', '', 'Draft carries an <AffiliateLink> without an affiliate disclosure — frontmatter.disclosure.type must be exactly "affiliate" (lowercase, unpadded; the renderer emits the FTC material-connection disclosure from that exact type — free text, case variants, and padding are not substitutes).');
  }
  // Hub-only during the pilot (astro parity — Codex #3646 r10 P1): a
  // spoke-targeted affiliate draft would park for owner review and then be
  // rejected by the astro gate; block it before the review item exists.
  // The publisher stamps HUB domains on every post, so hub-only means "no
  // NON-hub domain" (astro parity — Codex #3646 r24 P1).
  const isHubDomain = (d) => typeof d === 'string' && ['wavespestcontrol.com', 'www.wavespestcontrol.com'].includes(d.trim().toLowerCase().replace(/\.$/, ''));
  const declaredDomains = []
    .concat(Array.isArray(frontmatter?.domains) ? frontmatter.domains : [])
    .concat(Array.isArray(frontmatter?.tracking?.domains) ? frontmatter.tracking.domains : []);
  if (declaredDomains.some((d) => !isHubDomain(d))) {
    push('P0', 'AFFILIATE_POST_NOT_HUB_ONLY', '', 'Draft carries affiliate links and targets a non-hub domain — affiliate posts are hub-only during the pilot; remove the spoke targeting or every affiliate link.');
  }
  if (tags.length > AFFILIATE_LINK_MAX_PER_POST) {
    push('P1', 'EXCESSIVE_AFFILIATE_LINK_DENSITY', 'count', `Draft carries ${tags.length} affiliate links — the cap is ${AFFILIATE_LINK_MAX_PER_POST} per post (affiliate is fallback monetization, never the point of the page).`);
  }
  // The first RENDERED section heading — code fences, comments, and hidden
  // spans are masked (length-preserving, so tag offsets stay aligned): a
  // "## fake" inside a fenced block or comment is not a section.
  // Attr text is not a heading (<div title=\"\\n## fake\\n\"> renders no
  // section — Codex #3646 r25): mask attr values before the heading scan.
  // Statically hidden wrappers (class="hidden", {...props}) are blanked
  // FIRST, as the CTA view does — an invisible "## Fake" must not end the
  // opening section (Codex #3646 r36); the hidden walk reads attr
  // expressions before blankExpressions erases them.
  // Code/comments are blanked FIRST by the shared fence-aware blanker
  // (Codex #3646 r38) — its coordinates are the ones tag.start carries.
  const structureBase = blankStaticHiddenClassElements(blankNonRenderedMarkdown(String(body || '')));
  const structureMasked = maskJsxAttrQuotes(blankExpressions(blankDefinitelyHiddenContent(structureBase, blankExpressionStringLiterals(structureBase, { attrValues: false }))));
  const firstHeading = structureMasked.search(/^#{2,3}\s/m);
  if (tags.some((t) => firstHeading === -1 || t.start < firstHeading)) {
    push('P1', 'EXCESSIVE_AFFILIATE_LINK_DENSITY', 'opening', 'Draft places an affiliate link in the opening section (before the first section heading) — answer the reader\'s question first; product recommendations come later in the piece.');
  }
  if (!hasServiceCtaLink(body)) {
    push('P1', 'SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE', '', 'Draft carries affiliate links but no Waves service CTA (<InlineCTA> or an internal service/quote/calculator/city-service link) BEFORE the first affiliate link — affiliate is fallback monetization; the service CTA stays primary.');
  }
  return findings;
}

// Affiliate MATERIAL detector for reuse channels (newsletter, social,
// any surface that republishes blog copy) — affiliate links are web-only
// (approved channel: the rendered blog page). True on an <AffiliateLink>
// tag, any registry URL (approved tracking URL or plain fallback), or the
// recognizable affiliate-network URL shapes even for unregistered links.
// Runs REGARDLESS of GATE_AFFILIATE_LINKS: stripping must hold while the
// publish lane is dark and after a kill-switch flip.
const AFFILIATE_NETWORK_HOST_SUFFIXES = Object.freeze([
  'amzn.to', 'awin1.com', 'shareasale.com', 'anrdoezrs.net', 'jdoqocy.com',
  'tkqlhce.com', 'dpbolvw.net', 'prf.hn', 'pxf.io', 'sjv.io',
  'linksynergy.com', 'refersion.com', 'goaffpro.com',
]);
// Direct-merchant tracking parameters (in-house programs and network click
// refs carried on the merchant's own domain — Solutions' `?aff=`, Awin's
// `awc`, CJ's `cjevent`, Impact's `irclickid`, Rakuten's `ranMID`, ShareASale's
// `sscid`, Refersion's `rfsn`). Any URL carrying one is affiliate material
// on ANY host, so an unregistered product path on a citation-allowlisted
// merchant still hits the veto (Codex r5 P1). Names compared lowercased.
const AFFILIATE_QUERY_PARAMS = Object.freeze(new Set([
  'aff', 'affid', 'aff_id', 'affiliate', 'affiliate_id', 'affiliateid', 'afid',
  'awc', 'cjevent', 'cjdata', 'clickid', 'clickref', 'irclickid', 'irgwc',
  'ranmid', 'raneaid', 'ransiteid', 'sscid', 'rfsn', 'subid', 'sub_id',
  // generic referral/partner keys used by in-house programs (parity with the
  // astro raw-URL guard; fail closed)
  'ref', 'referral', 'referrer', 'partner', 'partner_id', 'partnerid', 'aff_sub', 'afftrack', 'promo_code', 'coupon',
]));
function hasAffiliateQueryParam(u) {
  for (const [k, v] of u.searchParams) {
    const key = k.toLowerCase();
    if (AFFILIATE_QUERY_PARAMS.has(key)) return true;
    if (key === 'utm_medium' && /affiliate/i.test(v)) return true;
  }
  return false;
}

// host + path (www-stripped, lowercased, trailing-slash-normalized) — the
// part of a retailer URL that identifies the PRODUCT; query/fragment are
// tracking and ordering noise.
// DNS-normalized host: lowercase, trailing dot stripped (amzn.to. resolves
// like amzn.to), leading www. dropped.
function normalizeAffiliateHost(hostname) {
  // At most ONE DNS root dot is stripped; an empty label (a..b, .host) is
  // malformed → '' (matches nothing — the URL still fails the host allowlist).
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!h || h.startsWith('.') || h.endsWith('.') || h.includes('..')) return '';
  return h.replace(/^www\./, '');
}

function affiliateUrlIdentity(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = normalizeAffiliateHost(u.hostname);
    const path = (u.pathname || '/').replace(/\/+$/, '') || '/';
    return `${host}${path}`;
  } catch { return null; }
}

// One URL → affiliate verdict. `u` is a parsed URL; registryIdentities is
// the host+path set of every registered product URL.
function urlIsAffiliate(u, registryIdentities) {
  const identity = affiliateUrlIdentity(u.href);
  if (identity && registryIdentities.has(identity)) return true;
  const host = normalizeAffiliateHost(u.hostname);
  if (AFFILIATE_NETWORK_HOST_SUFFIXES.some((sfx) => host === sfx || host.endsWith(`.${sfx}`))) return true;
  // Any Amazon marketplace (amazon.com / .co.uk / .de …) carrying an
  // associate parameter (parity with the astro guard + registry validator).
  if (/(^|\.)amazon\.[a-z.]+$/.test(host)) {
    for (const [k] of u.searchParams) { const key = k.toLowerCase(); if (key === 'tag' || key === 'ascsubtag') return true; }
  }
  if (hasAffiliateQueryParam(u)) return true;
  return false;
}

// Scheme-less link shapes that autolink or that a reader copies verbatim
// ("amzn.to/abc", "www.amazon.com/dp/X?tag=…", "//amzn.to/abc") — the
// absolute-URL scanner never sees them (Codex r6 P1). Candidate = a
// dotted host token followed by an optional path/query; each is parsed as
// https and judged by the same predicate as absolute URLs.
const SCHEMELESS_URL_RE = /(?:^|[\s(<\[>"'`])(?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(\/[^\s)>\]"'`]*|\?[^\s)>\]"'`]*)?/gi;

function containsAffiliateMaterial(text) {
  const raw = String(text || '');
  if (!raw) return false;
  const decoded = decodeEntitiesForScan(raw);
  const registryIdentities = new Set(
    affiliateRegistryModule().registryUrls().map(affiliateUrlIdentity).filter(Boolean),
  );
  for (const scan of decoded && decoded !== raw ? [raw, decoded] : [raw]) {
    // DIRECT position scan, not eachTag: a link nested in another
    // component's prop expression (<InlineCTA description={<AffiliateLink
    // …/>} />) renders and must be caught — eachTag consumes the outer tag
    // whole (Codex #3646 r41). Egress is fail-closed, so even attr-quoted
    // or string-spelled occurrences count.
    if (/<AffiliateLink(?=[\s/>])/i.test(scan)) return true;
    const urlRe = new RegExp(ABSOLUTE_URL_RE.source, 'gi');
    let m;
    while ((m = urlRe.exec(scan)) !== null) {
      const rawUrl = m[0].replace(/[.,;:!?]+$/, '');
      try { if (urlIsAffiliate(new URL(rawUrl), registryIdentities)) return true; } catch { /* malformed — not a match */ }
    }
    const bareRe = new RegExp(SCHEMELESS_URL_RE.source, 'gi');
    while ((m = bareRe.exec(scan)) !== null) {
      const candidate = `https://${m[1]}${(m[2] || '').replace(/[.,;:!?]+$/, '')}`;
      try { if (urlIsAffiliate(new URL(candidate), registryIdentities)) return true; } catch { /* not a URL */ }
    }
  }
  return false;
}

function allowedLinkHosts({ operatorCitations = false } = {}) {
  return new Set([
    ...HUB_DOMAINS,
    ...SPOKE_SITE_KEYS,
    ...TRUSTED_CITATION_HOSTS,
    ...String(process.env.CONTENT_ALLOWED_LINK_DOMAINS || '').split(','),
    // Archive.org includes user-uploaded files; operator scope only.
    ...(operatorCitations ? ['archive.org'] : []),
  ].map(normalizeHost).filter(Boolean));
}


function hostAllowed(host, allowed) {
  if (!host) return false;
  // Match the actual hostname suffix, never a substring such as .gov.example.com.
  if (host.endsWith('.gov')) return true;
  if (allowed.has(host)) return true;
  for (const a of allowed) {
    if (a && host.endsWith(`.${a}`)) return true;
  }
  return false;
}

// ANY absolute-scheme URL anywhere in the text — markdown links/images, raw
// HTML attributes, and bare prose URLs all contain this shape. Group 1 is the
// scheme: http(s) goes through the host allowlist; every other scheme
// (ftp:, gopher:, …) is rejected outright — the gate fails closed on any
// external reference, not just web links.
const ABSOLUTE_URL_RE = /\b([a-z][a-z0-9+.-]*):\/\/[^\s<>()"'\]]+/gi;
// ANY scheme in a link DESTINATION — schemes without '://' (ftp:host,
// webcal:, tel:, javascript:) never match the URL scan above, so the
// destination positions must be scanned for arbitrary schemes, not just the
// executable set. Three destination shapes carry a scheme:
//   - Markdown/MDX links and images: `[x](scheme:…)`, incl. the angle-
//     bracketed form `[x](<scheme:…>)`,
//   - href/src attributes: `href="scheme:…"`,
//   - CommonMark autolinks: `<scheme:…>` (no whitespace inside by spec).
// Policy: http(s) must be a proper `scheme://` form (group 2) — a no-slash
// `[spam](http:evil.com)` still NAVIGATES externally in browsers but never
// reaches the `://` host-allowlist scan, so it is rejected here; mailto is
// recipient-validated below; tel is Waves-number-validated below (the
// writer prompt MANDATES tap-to-call [(941) 297-5749](tel:+19412975749)
// links, so tel can't be blanket-blocked). Everything else is P0.
const MD_DEST_SCHEME_RE = /\]\(\s*<?\s*([a-z][a-z0-9+.-]*):(\/\/)?/gi;
// `\{?\s*` after `=`: these posts publish as MDX, so a JSX string-
// expression prop (href={"javascript:alert(1)"}) is a real link
// destination React will render — the quote-anchored form alone missed it.
// Backtick included: href={`javascript:...`} template literals render the
// same way and were invisible to the single/double-quote class.
const ATTR_SCHEME_RE = /\b(?:href|src)\s*=\s*\{?\s*["'`]?\s*([a-z][a-z0-9+.-]*):(\/\/)?/gi;
// A JSX expression prop whose value is NOT a plain string literal —
// template interpolation (`...${x}...`), concatenation ('java'+'script:'),
// an identifier — is a DYNAMIC link destination this static gate cannot
// verify at all, so it fails closed rather than hoping the scheme regexes
// see a contiguous literal. The literal test's backtick arm excludes `$`
// entirely: a template with no interpolation is a plain string; one with
// `${` is dynamic (and `[^}]*` cutting at the interpolation's inner `}`
// also fails the literal test — closed either way).
const ATTR_EXPR_PROP_RE = /\b(?:href|src)\s*=\s*\{([^}]*)\}/gi;
const PLAIN_STRING_LITERAL_RE = /^\s*(?:"[^"]*"|'[^']*'|`[^`$]*`)\s*$/;
// A JSX SPREAD attribute (<a {...{href:'javascript:...'}}>) delivers props
// without a literal `href=` token, so EVERY href/src scanner above and
// below is blind to it while React renders whatever destination it
// smuggles. Generated drafts have no legitimate use for spread syntax —
// the writer emits markdown links and plain-prop JSX — so ANY `{...` in
// publishable text fails closed rather than trying to statically evaluate
// the spread expression. Not anchored to a detectable tag context: a `>`
// inside a quoted prop defeats "inside a tag" matching, and a stray
// `{...` in prose costs only a parked draft.
const JSX_SPREAD_RE = /\{\s*\.\.\./;
const AUTOLINK_SCHEME_RE = /<([a-z][a-z0-9+.-]*):(\/\/)?[^>\s]*>/gi;
// Reference-style Markdown definitions — `[bad]: javascript:alert(1)` on
// its own line becomes the destination of every `[click][bad]` use, and
// none of the three inline shapes above see it.
const REF_DEF_SCHEME_RE = /^ {0,3}\[[^\]]+\]:\s*<?\s*([a-z][a-z0-9+.-]*):(\/\/)?/gim;
const ALLOWED_DEST_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);
// Protocol-relative URL (//host/path) — scheme-less external reference that
// bypasses an https?:// scan. Host shapes: dotted-TLD name, IPv4 literal,
// bracketed IPv6 literal, or localhost — an IP/single-label host is just as
// browser-navigable as a named one, so requiring an alphabetic TLD alone
// left `//127.0.0.1/x` and `//localhost/x` clean. The dotted-TLD arm keeps
// prose slashes ("and//or", path fragments) from tripping; `<` in the
// prefix class covers Markdown's angle-bracketed destination form and `>`
// in the terminator lookahead closes it. Optional userinfo before the host:
// a browser sends "//user@host/x" to host (Codex r7 on #5191).
const PROTOCOL_RELATIVE_RE = /(?:^|[\s("'[=<])\/\/(?:[^\s/?#\\"'<>]*@)?(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\]|localhost\b|[a-z0-9][a-z0-9.-]*\.[a-z]{2,})(?=[/:\s"')\]>]|$)/i;
const MAILTO_RE = /\bmailto:([^\s"'<>)\]]+)/gi;
// tel: destinations — validated against the Waves phone allowlist, exactly
// like mailto recipients are validated against the business domain. The
// capture is deliberately CATCH-ALL (anything up to a delimiter, even
// empty): tel is whitelisted in the scheme pre-scan, so any tel: use whose
// number portion this didn't match would fall through UNVALIDATED —
// `tel:911` and `tel:abc` must reach isWavesPhone and fail there.
const TEL_RE = /\btel:([^\s"'<>)\]]*)/gi;

// Single-pass HTML-entity decode (ASCII range) for the link scan: a browser
// decodes `href="javascript&#58;alert(1)"` (or &colon;/&#x3a;) into a live
// javascript: link, so the scanner must see what the browser sees. &amp; is
// decoded LAST, mirroring a single browser decode — `&amp;#58;` renders as
// literal "&#58;" text, not a colon, and must stay that way here too.
// Scanning a decoded COPY can only find more, never less (fail-closed).
// Sentinel standing in for an ENTITY-DECODED tab/LF/CR (see the decoder
// below). \u0001 is itself a C0 control, so range checks like the mailto
// recipient scan treat it exactly like the control it stands for; a
// LITERAL \u0001 in a draft matches the same fail-closed arms, which is
// the right direction. The regex arms below hardcode \u0001 — keep them
// in sync with this constant.
const CTRL_SENTINEL = '\u0001';
function decodeEntitiesForScan(s) {
  // The `;` is OPTIONAL on the numeric forms: HTML treats a semicolonless
  // numeric character reference as a parse error but still decodes it in
  // attribute values, so `href="javascript&#58alert(1)"` is a live
  // javascript: link and the scanner must decode it identically. Named
  // references keep the mandatory `;` (they are NOT legacy-decoded without
  // it when followed by alphanumerics).
  // Entity-produced CONTROL characters (tab/LF/CR — the three browsers
  // strip while parsing URLs) decode to the CTRL_SENTINEL instead of the
  // real control. This preserves the distinction the tokenizer makes and a
  // plain decode erases: a char-reference control is PART of an attribute
  // value (href=java&#9;script: is a live javascript: link), while a
  // literal control in the source TERMINATES an unquoted value (a newline
  // between props is just formatting).
  const ctl = (c) => (c === 9 || c === 10 || c === 13 ? CTRL_SENTINEL : String.fromCharCode(c));
  return String(s)
    .replace(/&#x([0-9a-f]{1,6});?/gi, (m0, h) => {
      const c = parseInt(h, 16);
      return c > 0 && c < 128 ? ctl(c) : m0;
    })
    .replace(/&#(\d{1,7});?/g, (m0, d) => {
      const c = parseInt(d, 10);
      return c > 0 && c < 128 ? ctl(c) : m0;
    })
    // Browser-recognized NAMED control references — &Tab;/&NewLine; decode
    // in attribute values just like the numeric forms (there is no named CR).
    .replace(/&Tab;/gi, CTRL_SENTINEL)
    .replace(/&NewLine;/gi, CTRL_SENTINEL)
    .replace(/&colon;/gi, ':')
    .replace(/&sol;/gi, '/')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

// A link DESTINATION carrying embedded tab/CR/newline: browsers STRIP these
// while parsing hrefs, so "java&#x09;script:" is a live javascript: link
// whose scheme no regex sees contiguously. Entity-produced controls arrive
// as CTRL_SENTINEL (see decodeEntitiesForScan); LITERAL controls typed in
// the source only count where the tokenizer keeps them in the value —
// inside QUOTED/template/markdown destinations. In an UNQUOTED value a
// literal control is a terminator (plain formatting between props), so that
// arm matches the sentinel alone: any entity-decoded control in or adjacent
// to the value (including a LEADING one — href=&#9;javascript: keeps its
// tab and URL parsing strips it) fails closed, while a real newline before
// the next prop — even one whose value happens to contain a colon, like
// aria-label="Pest: control" — never can.
const DEST_CONTROL_RE = new RegExp([
  /\]\(\s*<?[^)]*[\t\r\n\u0001][^)]*\)/.source,
  /\b(?:href|src)\s*=\s*\{?\s*"[^"]*[\t\r\n\u0001][^"]*"/.source,
  /\b(?:href|src)\s*=\s*\{?\s*'[^']*[\t\r\n\u0001][^']*'/.source,
  /\b(?:href|src)\s*=\s*\{?\s*`[^`]*[\t\r\n\u0001][^`]*`/.source,
  /\b(?:href|src)\s*=\s*[^\s>]*\u0001/.source,
  // 'i': browsers treat attribute names case-insensitively, so HREF=/Src=
  // must hit every arm above — the sibling scheme regexes already carry it.
].join('|'), 'i');


// Generated posts publish as executable .mdx, and nothing in a blog post
// needs to ship code. Banning these tags outright is what finally ends the
// "is this URL in an executable position?" question: there IS no executable
// position, so a named citation URL cannot be turned into one (Codex).
// A CLOSED ALLOWLIST of raw HTML permitted in generated posts. A blacklist
// kept missing actives — script/iframe/object/embed, then meta, base, link,
// style — and each miss was executable in MDX (redirects, URL rebasing,
// injected CSS). Anything not listed here is rejected, so the next active
// element nobody thought of is rejected by default (Codex).
//
// Uppercase names are MDX COMPONENTS (<ComparisonTable>), which are the
// writer contract and are validated by their own gates — not raw HTML.
const PASSIVE_HTML_TAGS = new Set([
  'p', 'br', 'hr', 'span', 'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav',
  'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'code', 'pre', 'kbd', 'samp', 'var', 'abbr', 'cite', 'q', 'blockquote', 'time', 'address',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup', 'col',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'a', 'img', 'figure', 'figcaption', 'picture', 'details', 'summary',
]);

// Is this MDX expression a pure DATA LITERAL? Decided by tokenizing rather
// than sniffing for "(" or "=>": character heuristics kept admitting other
// executable shapes ("{globalThis.x}", "{a.b}", tagged templates). The only
// tokens allowed are string / number / boolean / null literals, the array and
// object punctuation, and identifiers in KEY position. Anything else — an
// identifier that is not a key, an operator, a call — makes it executable.
function isLiteralExpression(expr) {
  const body = String(expr || '').replace(/^\{/, '').replace(/\}$/, '');
  let i = 0;
  const n = body.length;
  while (i < n) {
    const ch = body[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      let interpolated = false;
      while (i < n && body[i] !== quote) {
        if (quote === '`' && body[i] === '$' && body[i + 1] === '{') interpolated = true;
        i += body[i] === '\\' ? 2 : 1;
      }
      if (i >= n) return false;
      // A backtick string is a plain literal only WITHOUT interpolation —
      // "${…}" executes.
      if (interpolated) return false;
      i += 1;
      continue;
    }
    // Lexer-valid comments are trivia, not executable syntax — a
    // supported static container may carry them (Codex #3646 r39).
    if (ch === '/' && body[i + 1] === '*') { const e = body.indexOf('*/', i + 2); if (e === -1) return false; i = e + 2; continue; }
    if (ch === '/' && body[i + 1] === '/') { while (i < n && body[i] !== '\n') i += 1; continue; }
    if ('[]{},:'.includes(ch)) { i += 1; continue; }
    if (/[-+]/.test(ch) && /\d/.test(body[i + 1] || '')) { i += 1; continue; }
    if (/\d/.test(ch)) { while (i < n && /[\d._eE+-]/.test(body[i])) i += 1; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < n && /[\w$]/.test(body[j])) j += 1;
      const word = body.slice(i, j);
      let k = j;
      while (k < n && /\s/.test(body[k])) k += 1;
      // A bare identifier is only data when it is an object KEY.
      if (!['true', 'false', 'null', 'undefined'].includes(word) && body[k] !== ':') return false;
      i = j;
      continue;
    }
    return false; // operators, calls, backticks, anything else
  }
  return true;
}

// photoAllowedUrls (Codex P1, 2026-09-28): licensed identification-photo /
// source-page / license URLs are a SEPARATE exact-URL allowance from
// requiredSourceUrls — they may only ever exempt a link from
// DISALLOWED_EXTERNAL_LINK, never stand in as sourcing evidence for a
// factual or price claim. Kept as its own parameter (merged into the SAME
// exactUrls set used below) rather than folded into requiredSourceUrls, so
// callers outside this function (priceFinding, findHardcodedPrice) can
// never receive them by accident.
function externalLinkFinding(text, { operatorCitations = false, requiredSourceUrls = [], photoAllowedUrls = [] } = {}) {
  const body = decodeEntitiesForScan(String(text || ''));
  if (!body) return null;
  // MDX ESM: an "import"/"export" statement at the start of a line is
  // executable module code, not prose, and no tag or expression scan sees it
  // (Codex). Generated posts have no reason to carry either.
  // No whitespace is required after the keyword — "import{x}from'y'" is
  // valid — and the line may be indented with any Unicode space or a
  // blockquote marker (Codex).
  // Comment-blanked: "{/* … */}import x from 'y'" kept the line from
  // starting with the keyword (Codex).
  const esm = /^[\s>]*(import|export)(?=[\s{*'"(])/m.exec(blankComments(body));
  if (esm) {
    return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains an MDX "${esm[1]}" statement — generated posts publish as .mdx and must never declare modules. Remove it.`);
  }
  // ANY MDX expression is executable at render, INCLUDING a component prop —
  // "<Comp onClick={fetch('https://named-source')} />" is as live as a
  // top-level one, and excluding tag interiors left exactly that hole
  // (Codex). Real component props carry data, not URLs; links are Markdown.
  {
    for (let i = 0; i < body.length; i += 1) {
      if (body[i] !== '{') continue;
      let depth = 0;
      let j = i;
      for (; j < body.length; j += 1) {
        const ch = body[j];
        if (ch === '"' || ch === "'" || ch === '`') {
          const q = ch; j += 1;
          while (j < body.length && body[j] !== q) j += body[j] === '\\' ? 2 : 1;
          continue;
        }
        if (ch === '{') depth += 1;
        else if (ch === '}') { depth -= 1; if (depth === 0) break; }
      }
      if (j >= body.length) break;
      const expr = body.slice(i, j + 1);
      // A closed rule, not a URL sniff: an expression may only be a COMMENT
      // or a LITERAL prop value. Calls, arrows and template interpolation
      // execute, and an executable expression needs no literal URL to reach
      // the network — "{fetch(atob('…'))}" has none (Codex).
      const isComment = /^\{\s*\/\*[\s\S]*\*\/\s*\}$/.test(expr);
      const isLiteral = isLiteralExpression(expr);
      if (!isComment && !isLiteral) {
        return finding('P0', 'DISALLOWED_EXTERNAL_LINK', 'Draft contains an executable MDX expression — generated posts may carry only literal component props and comments. Write content as Markdown.');
      }
      if (/:\/\//.test(expr)) {
        // EXCEPTION (Codex #3646 r26): a LITERAL component prop may carry
        // brief-required citation URLs (the SpiderIdBoard source.url
        // contract). Allowed ONLY when every :// belongs to an https URL
        // that is an EXACT brief-required source and no affiliate material
        // rides along; anything else keeps the P0.
        const exprExact = allowedExactSourceUrls(requiredSourceUrls);
        const exprUrls = expr.match(new RegExp(ABSOLUTE_URL_RE.source, 'gi')) || [];
        const schemeHits = (expr.match(/:\/\//g) || []).length;
        // ONLY the species data prop qualifies — an expression on src/href/
        // any other prop stays as live as ever (r14 ruling preserved).
        const attrName = (/([A-Za-z_][\w-]*)\s*=\s*$/.exec(s0(body, i)) || [])[1] || '';
        const citationOnly = attrName === 'species'
          && exprUrls.length > 0
          && exprUrls.length === schemeHits
          && !containsAffiliateMaterial(expr)
          && exprUrls.every((u) => /^https:\/\//i.test(u) && exprExact.has(normalizeSourceUrl(u.replace(/[.,;:!?"']+$/, '')) || '\u0000'));
        if (!citationOnly) {
          return finding('P0', 'DISALLOWED_EXTERNAL_LINK', 'Draft contains a URL inside an MDX expression — expressions execute at render and are never citations (a literal component prop may cite ONLY exact brief-required source URLs). Write other links as Markdown.');
        }
      }
      i = j;
    }
  }
  for (const tag of eachTag(body)) {
    if (/^[A-Z]/.test(tag.name.charAt(0)) || /^[A-Z]/.test((/^<\/?([A-Za-z][\w-]*)/.exec(body.slice(tag.start, tag.end + 1)) || [])[1] || '')) continue;
    if (PASSIVE_HTML_TAGS.has(tag.name)) {
      // A passive ELEMENT can still carry an active ATTRIBUTE: any "on*"
      // handler is inline JavaScript regardless of which tag holds it
      // (Codex). Allowlisting the tag is not allowlisting its attributes.
      const handler = /(?:^|\s)(on[a-z]+)\s*=/i.exec(tag.attrs || '');
      if (handler) {
        return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains the inline event handler "${handler[1]}" — generated posts must never ship JavaScript. Remove it.`);
      }
      continue;
    }
    return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains the raw HTML tag "<${tag.name}", which is not on the passive-content allowlist — generated posts publish as .mdx and must never ship code, redirects, rebased URLs or injected styles. Use Markdown or an approved component.`);
  }
  if (DEST_CONTROL_RE.test(body)) {
    return finding('P0', 'DISALLOWED_EXTERNAL_LINK', 'Draft contains a link destination with embedded control characters (tab/newline) — browsers strip these while parsing, which can smuggle an executable scheme. Remove them.');
  }
  if (JSX_SPREAD_RE.test(body)) {
    return finding('P0', 'DISALLOWED_EXTERNAL_LINK', 'Draft contains a JSX spread attribute ("{...") — spread props deliver link destinations no href/src scanner can see and cannot be statically validated. Write explicit literal props.');
  }
  const exprPropRe = new RegExp(ATTR_EXPR_PROP_RE.source, ATTR_EXPR_PROP_RE.flags);
  let ep;
  while ((ep = exprPropRe.exec(body)) !== null) {
    if (!PLAIN_STRING_LITERAL_RE.test(ep[1])) {
      return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a link/image prop with a dynamic (non-literal) JSX expression ("${ep[0].slice(0, 60)}") — a computed destination cannot be statically validated. Use a plain quoted string.`);
    }
  }
  for (const src of [MD_DEST_SCHEME_RE, ATTR_SCHEME_RE, AUTOLINK_SCHEME_RE, REF_DEF_SCHEME_RE]) {
    const destRe = new RegExp(src.source, src.flags);
    let dm;
    while ((dm = destRe.exec(body)) !== null) {
      const scheme = dm[1].toLowerCase();
      if (!ALLOWED_DEST_SCHEMES.has(scheme)) {
        return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a link destination with the "${scheme}:" scheme ("${dm[0].slice(0, 60)}") — only http(s) links to allowlisted hosts, @wavespestcontrol.com mailto links, Waves tel: links, or relative internal paths are permitted.`);
      }
      if ((scheme === 'http' || scheme === 'https') && dm[2] !== '//') {
        return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a no-slash "${scheme}:" destination ("${dm[0].slice(0, 60)}") — browsers still navigate these externally but the host can't be allowlist-checked. Use a full ${scheme}:// URL or a relative internal path.`);
      }
    }
  }
  const telRe = new RegExp(TEL_RE.source, 'gi');
  let t;
  while ((t = telRe.exec(body)) !== null) {
    // The dialer places the WHOLE digit string, so length is validated
    // BEFORE the allowlist: isWavesPhone keys on the last 10 digits (right
    // for finding a Waves number inside prose), but a padded
    // tel:9999412975749 would dial a non-Waves number that merely ENDS in
    // an owned line. Exactly 10 digits, or 11 with a leading 1, only.
    const digits = String(t[1] || '').replace(/\D/g, '');
    const dialableShape = digits.length === 10 || (digits.length === 11 && digits[0] === '1');
    const { isWavesPhone } = require('./waves-phones');
    if (!dialableShape || !isWavesPhone(digits)) {
      return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a tel: link to "${t[1].trim() || '(empty)'}", which is not a Waves phone number — tap-to-call links may only dial the business's own lines.`);
    }
  }
  const allowed = allowedLinkHosts({ operatorCitations });
  const exactUrls = allowedExactSourceUrls([...requiredSourceUrls, ...photoAllowedUrls]);
  // Host trust never bypasses the executable-markup checks above or the
  // affiliate check below. A URL in an MDX expression still needs an exact
  // brief source even when its domain is a trusted citation source.
  const urlRe = new RegExp(ABSOLUTE_URL_RE.source, 'gi');
  let m;
  while ((m = urlRe.exec(body)) !== null) {
    // Trim trailing sentence punctuation: the bare-URL charset admits , ; .
    // ! ? so prose like "see https://wavespestcontrol.com, then call" would
    // otherwise parse hostname "wavespestcontrol.com," and P0 a legit link.
    const rawUrl = m[0].replace(/[.,;:!?]+$/, '');
    const scheme = m[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a "${scheme}:" URL ("${rawUrl.slice(0, 60)}") — only http(s) links to allowlisted hosts (or relative internal paths) are permitted.`);
    }
    let host = null;
    try { host = new URL(rawUrl).hostname; } catch { host = null; }
    const norm = normalizeHost(host);
    // Affiliate material is vetoed BEFORE any citation allowance: a tagged
    // retailer URL smuggled in as a brief "required source" or hosted on
    // CONTENT_ALLOWED_LINK_DOMAINS must never bypass the registry/component
    // model (Codex r3 P1).
    if (containsAffiliateMaterial(rawUrl)) {
      return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft links a raw affiliate/tracking URL ("${rawUrl.slice(0, 60)}") — affiliate products are referenced ONLY through <AffiliateLink product="…">, never a URL, and no citation allowance applies.`);
    }
    if (exactUrls.has(normalizeSourceUrl(rawUrl) || '\u0000')) continue;
    // NO affiliate bypass here by design: blog bodies reference affiliate
    // products through <AffiliateLink product=…> only, so a raw tracking
    // URL is always this P0 (affiliateComponentFindings owns the component
    // rules).
    if (!hostAllowed(norm, allowed)) {
      return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft links to "${host || rawUrl.slice(0, 60)}", which is not the hub, a fleet spoke, or an allowlisted citation domain — external links are blocked (spam/injection guard). Use internal links, or add the domain to CONTENT_ALLOWED_LINK_DOMAINS if this citation is editorially approved.`);
    }
  }
  const mailtoRe = new RegExp(MAILTO_RE.source, 'gi');
  while ((m = mailtoRe.exec(body)) !== null) {
    // The address portion before `?` never inherits trust from the query
    // ("mailto:attacker@x?subject=info@wavespestcontrol.com" must fail an
    // endsWith check), and every comma-separated recipient must be on the
    // company domain. Percent-DECODE before splitting: the mail client
    // decodes "attacker@gmail.com%2Cinfo@wavespestcontrol.com" into two
    // recipients, so the guard must split on what the client sees; an
    // undecodable address fails closed.
    const [rawAddressPart, queryPart] = m[1].split('?');
    let addressPart;
    try { addressPart = decodeURIComponent(String(rawAddressPart || '')); } catch {
      return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a mailto link with an undecodable address ("${String(rawAddressPart || '').slice(0, 60)}") — remove it.`);
    }
    // Decoded control characters (%0A/%0D) act as separators/header breaks
    // in mail clients — an address that contains any is smuggling, and no
    // legitimate recipient carries one. Fail closed before splitting.
    if (/[\u0000-\u001F]/.test(addressPart)) {
      return finding('P0', 'DISALLOWED_EXTERNAL_LINK', 'Draft contains a mailto link whose address decodes to control characters — remove it.');
    }
    // Split on semicolons as well as commas — common mail clients accept
    // both as recipient separators, so "attacker@x;info@waves…" must not
    // pass as one string that happens to END on the company domain.
    const recipients = addressPart.split(/[,;]/).map((r) => r.trim().toLowerCase()).filter(Boolean);
    if (recipients.length === 0 || recipients.some((r) => !r.endsWith('@wavespestcontrol.com'))) {
      return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a mailto link to "${addressPart.slice(0, 80)}" — only @wavespestcontrol.com addresses are allowed.`);
    }
    // Query headers can ADD recipients (to/cc/bcc) — those are subject to
    // the same allowlist; a malformed/undecodable value fails closed.
    for (const kv of String(queryPart || '').split('&')) {
      if (!kv) continue;
      const eq = kv.indexOf('=');
      // Decode the header NAME like the value below — mail clients decode
      // "?b%63c=" to bcc, so a raw-key compare would skip the recipient
      // check entirely. Undecodable fails closed.
      let key = (eq === -1 ? kv : kv.slice(0, eq)).trim();
      try { key = decodeURIComponent(key); } catch {
        return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a mailto link with an undecodable query header ("${key.slice(0, 40)}") — remove it.`);
      }
      key = key.trim().toLowerCase();
      let value = eq === -1 ? '' : kv.slice(eq + 1);
      try { value = decodeURIComponent(value); } catch {
        return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a mailto link with an undecodable "${key}" header — remove it.`);
      }
      // EVERY header value is decoded and control-checked BEFORE the
      // recipient-key filter below: mail clients can treat decoded CR/LF
      // as header separators, so ?subject=Hi%0Abcc:attacker@... smuggles a
      // recipient through a "harmless" field the old order never decoded.
      if (/[\u0000-\u001F]/.test(value)) {
        return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a mailto link whose "${key}" header decodes to control characters — remove it.`);
      }
      if (key !== 'to' && key !== 'cc' && key !== 'bcc') continue; // subject/body etc. add no recipients (control-clean ones are fine)
      const extra = value.split(/[,;]/).map((r) => r.trim().toLowerCase()).filter(Boolean);
      if (extra.length === 0 || extra.some((r) => !r.endsWith('@wavespestcontrol.com'))) {
        return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a mailto link whose "${key}" header adds a non-Waves recipient — only @wavespestcontrol.com addresses are allowed.`);
      }
    }
  }
  const proto = body.match(PROTOCOL_RELATIVE_RE);
  if (proto) {
    return finding('P0', 'DISALLOWED_EXTERNAL_LINK', `Draft contains a protocol-relative URL ("${proto[0].trim()}") — use a relative internal path or an allowlisted absolute URL.`);
  }
  return null;
}

// `frontmatter`: every string in it is checked on its own, a URL-valued
// field (next_steps[].href) included.
function competitorLinkFinding(text, frontmatter = null) {
  let urls = [];
  try {
    urls = require('./competitor-links').competitorLinkUrlsIn(frontmatter, text);
  } catch (err) {
    return finding('P1', 'COMPETITOR_LINK', `Competitor-link check unavailable (${err.message}) — held for review rather than risk publishing a link to a competitor's site.`);
  }
  if (!urls.length) return null;
  return finding('P1', 'COMPETITOR_LINK', `Draft links to a competitor's site ("${urls[0].slice(0, 80)}"${urls.length > 1 ? ` and ${urls.length - 1} more` : ''}) — owner ruling: never link a competitor's website. Keep the wording, drop the link.`);
}

// ── MDX component gate ──────────────────────────────────────────────
// SAFE_MDX_COMPONENTS mirrors the RECONCILED Astro component contract
// (wavespestcontrol-astro PR #342): the set where
//   1. packages/blog-schema/schema.ts COMPONENT_NAMES (the publish-gate
//      catalog — an uncataloged name rejects the PR) and
//   2. src/layouts/BlogPostLayout.astro mdxComponents (the renderer registry
//      — a cataloged-but-unregistered name crashes the MDX build with
//      "Expected component X to be defined")
// agree on an implemented component. Before #342 the two had drifted: the
// writer's favorite <SeasonalPressureChart>/<HomeZoneMap> were registered but
// uncataloged, so every post embedding them parked at the Astro gate after a
// full generation spend, while 14 phantom catalog names (WhyTrustUs, TLDR,
// DataCallout, ProTip, …) had no renderer at all. Any PascalCase JSX tag
// outside this set is a P0 — the draft routes to review exactly like the
// other body-policy P0s. If the astro catalog changes again, update this
// list to the new catalog∩renderer intersection.
const SAFE_MDX_COMPONENTS = Object.freeze([
  // Affiliate product link (wavespestcontrol-astro #503, owner monetization
  // pilot 2026-08-31) — the ONLY way a body links an affiliate product;
  // affiliateComponentFindings owns its rules.
  'AffiliateLink',
  'AppPhone',
  'BottomLineBox',
  'ComparisonTable',
  'HomeZoneMap',
  'HonestRejection',
  // Mid-article service CTA card — registered in BlogPostLayout since its
  // creation, cataloged upstream 2026-08-31 (#503).
  'InlineCTA',
  'PestEvidenceGrid',
  'SeasonalPressureChart',
  // Cataloged + registered upstream before #503; the portal set had drifted.
  'SpiderIdBoard',
]);

const SAFE_MDX_COMPONENT_SET = new Set(SAFE_MDX_COMPONENTS);
// A PascalCase JSX opening tag — the shape MDX treats as a component
// invocation. Member expressions (<ComparisonTable.Row>) are captured WHOLE
// so an invented subcomponent of a safe root can never slip through — the
// dotted name is not in the closed set. Underscores are legal JSX identifier
// characters (<Pro_Tip> is a component, and an undefined one). Closing tags
// (</X>) reuse the same name and need no extra scan.
const JSX_COMPONENT_TAG_RE = /<([A-Z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\b/g;

function collectComponentCounts(text) {
  const counts = new Map();
  const re = new RegExp(JSX_COMPONENT_TAG_RE.source, JSX_COMPONENT_TAG_RE.flags);
  let m;
  while ((m = re.exec(String(text || ''))) !== null) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  return counts;
}

// exemptComponentCounts: refresh grandfathering, by OCCURRENCE COUNT — a
// refresh that preserves one legacy <Callout> must not thereby earn a free
// pass to ADD more of them; only up to the prior body's count of each
// uncataloged name is preserved-legacy, every occurrence past that is a
// writer addition and gates like new content.
function uncatalogedComponentFinding(body, exemptComponentCounts = null) {
  for (const [name, count] of collectComponentCounts(body)) {
    if (SAFE_MDX_COMPONENT_SET.has(name)) continue;
    const grandfathered = exemptComponentCounts ? (exemptComponentCounts.get(name) || 0) : 0;
    if (count <= grandfathered) continue;
    return finding('P0', 'UNCATALOGED_COMPONENT', `Draft embeds <${name}>, which is not in the safe MDX component set (${SAFE_MDX_COMPONENTS.join(', ')})${grandfathered ? ` — the draft carries ${count} occurrence(s) but the live page only had ${grandfathered}, so the surplus is a writer addition` : ''} — uncataloged components are rejected by the Astro publish gate or crash the build. Remove it or express the content in markdown.`);
  }
  return null;
}

// ── citation-token residue gate ─────────────────────────────────────
// A model-side citation apparatus (<cite index="12">…</cite>, bare
// index="N" tokens, or markdown footnotes [^1] / [^1]: …) leaking into
// publishable copy — one live draft shipped 12 of them. There is no
// legitimate use for this markup in a draft: real sourcing is prose
// attribution plus an allowlisted link.
// Covers HTML cite tags, quoted AND unquoted index=N props, markdown
// footnotes, and the raw model-tooling artifacts (citeturn…, 【N†source】,
// :contentReference[oaicite:N]) — none has a legitimate published form.
// The Unicode private-use range covers the OpenAI citation GLYPHS
// themselves (citeturn0search0 wraps its token in U+E200-block
// characters) — the glyphs are invisible in rendered copy but ship as
// garbage bytes, and no legitimate draft contains PUA characters.
const CITATION_RESIDUE_RE = /<\/?cite\b|\bindex\s*=\s*["']?\d+|\[\^[^\]]{1,30}\]|\bciteturn\w+|【[^】\n]{0,40}】|:contentReference\[|\boaicite\b|[\uE000-\uF8FF]/i;

function citationResidueFinding(text) {
  const m = String(text || '').match(CITATION_RESIDUE_RE);
  if (!m) return null;
  return finding('P0', 'CITATION_TOKEN_RESIDUE', `Draft contains raw citation markup ("${m[0]}") — model citation tokens must never ship. Attribute sources in prose instead.`);
}

// ── citation-residue strip (deterministic pre-gate repair) ──────────
// Since 2026-07-27 the managed-agent writer emits <cite> wrappers on most
// FIRST drafts with no portal change (upstream model behavior), so the
// gate above was spending the run's single autonomous redraft on markup
// this comment block already declares has "no legitimate published form"
// — and the redraft then died on a DIFFERENT finding (3 straight zero-post
// days, 08-02→08-04). emit_draft strips the UNAMBIGUOUS artifacts at
// capture instead: <cite>…</cite> wrappers keep their inner text (the
// prose attribution IS the content) and the pure tokens delete outright.
// The AMBIGUOUS forms stay with the gate — bare index=N also appears in
// legitimate component props, and deleting a markdown footnote silently
// drops content a human should look at. Kept adjacent to
// CITATION_RESIDUE_RE so detector and stripper can never drift.
// Attribute matcher tolerates '>' inside quoted attribute values
// (<cite title="UF > IFAS">) — same reason the tag scanner below is
// quote-aware; a naive [^>]* would cut the tag short and leave residue.
const CITE_ATTRS_SRC = '(?:[^>"\']|"[^"]*"|\'[^\']*\')*';
const CITE_WRAPPER_RE = new RegExp(`<cite\\b${CITE_ATTRS_SRC}>([\\s\\S]*?)<\\/cite\\s*>`, 'gi');
const CITE_STRAY_TAG_RE = new RegExp(`<\\/?cite\\b${CITE_ATTRS_SRC}>`, 'gi');
// Case-insensitive + bare-`oaicite` coverage keeps the stripper in sync
// with CITATION_RESIDUE_RE above (which is /i and matches \\boaicite\\b) —
// the full :contentReference[...]{...} alternative sits FIRST so the
// complete form wins over the bare-word delete.
const CITE_TOKEN_RE = /:contentReference\[[^\]]{0,60}\](\{[^}]{0,80}\})?|\bciteturn\w+|\boaicite\b|【[^】\n]{0,40}】|[\uE000-\uF8FF]/gi;

function stripCitationResidue(text) {
  const original = String(text || '');
  const stripped = original
    .replace(CITE_WRAPPER_RE, '$1')
    .replace(CITE_STRAY_TAG_RE, '')
    .replace(CITE_TOKEN_RE, '');
  return { text: stripped, changed: stripped !== original };
}

// ── off-footprint service-claim gate ────────────────────────────────
// Regional SWFL cities Waves does NOT serve. The canonical footprint is
// config/locations CITY_TO_LOCATION; this candidate list is filtered against
// it at scan time so a city added to the real footprint automatically drops
// out of the blocklist. A blocked city is only a P0 inside a SERVICE-CLAIM
// context (we serve / your home / call-schedule-book / our technicians /
// same-day within ~90 chars) — bare educational mentions ("tegu lizards
// spread from Fort Myers") must pass.
// Regional SWFL leak candidates plus the major FL metros a "Southwest
// Florida" writer plausibly names. Deliberate EXCLUSIONS: "St. Augustine"
// (the grass — "your St. Augustine lawn" is core footprint copy) and
// person-name cities like "Brandon" — both would false-positive constantly.
const OUT_OF_AREA_CITY_CANDIDATES = Object.freeze([
  'Fort Myers', 'Cape Coral', 'Naples', 'Bonita Springs', 'Marco Island',
  'Estero', 'Lehigh Acres', 'St. Petersburg', 'Tampa', 'Winter Haven',
  'Plant City', 'Clearwater', 'Orlando', 'Miami', 'Jacksonville',
  'Fort Lauderdale', 'Tallahassee', 'Gainesville', 'Lakeland', 'Kissimmee',
  'Ocala', 'Port St. Lucie', 'Palm Beach', 'West Palm Beach', 'Hialeah', 'Boca Raton',
  // Broader FL metros (curated — full-state coverage stays a curated list
  // by design).
  'Daytona Beach', 'Melbourne', 'Palm Bay', 'Vero Beach', 'Fort Pierce',
  'Pensacola', 'Panama City', 'Spring Hill', 'Brooksville',
  // Nearby SWFL towns/islands a regional writer plausibly names.
  'Sanibel', 'Captiva', 'Arcadia', 'Sebring', 'Immokalee', 'LaBelle',
  // County-level phrasings of the same out-of-area markets. Footprint
  // counties (Manatee/Sarasota/Charlotte + served south Hillsborough) are
  // deliberately absent.
  'Lee County', 'Collier County', 'Pinellas County', 'Hendry County',
  'DeSoto County', 'Polk County', 'Miami-Dade County', 'Broward County',
  // 2026-08-27 (topic-targeting gate, hook r4): the remaining FL cities of
  // ~40k+ plus named destination geos, and the US metros a writer might
  // target. Still curated: this list also drives the PROSE footprint-claim
  // scan, so places that are ordinary words or person names (Sunrise,
  // Plantation, Cocoa, Mobile, Stuart, Brandon, Homestead, Jupiter, Boston,
  // Phoenix, Austin, …) stay out — "protects your homestead" is not a claim
  // about Homestead, FL. The topic-targeting gate matches those separately,
  // and only with geographic context (topic-targeting-gate CONTEXT_PLACE_NAMES).
  'Coral Springs', 'Miramar', 'Pompano Beach', 'Deerfield Beach',
  'Boynton Beach', 'Delray Beach', 'Lauderhill', 'Tamarac', 'Miami Gardens', 'Miami Beach', 'Doral', 'Coral Gables', 'North Miami', 'Pembroke Pines', 'Palm Beach Gardens', 'Royal Palm Beach', 'Lake Worth', 'Titusville', 'Merritt Island', 'Cocoa Beach', 'Palm Coast', 'Ormond Beach',
  'Port Orange', 'New Smyrna Beach', 'Deltona', 'DeLand', 'Sanford', 'Apopka',
  'Altamonte Springs', 'Winter Park', 'Winter Garden', 'Winter Springs',
  'Oviedo', 'Poinciana', 'Bartow', 'Haines City', 'Lake Wales',
  'Zephyrhills', 'Wesley Chapel', 'New Port Richey', 'Dunedin', 'Pinellas Park', 'Palm Harbor', 'Tarpon Springs', 'Oldsmar', 'Temple Terrace',
  'Valrico', 'Fort Walton Beach', 'Crestview',
  'Panama City Beach', 'Lake City', 'Palatka', 'Fernandina Beach',
  'Jacksonville Beach', 'Ponte Vedra', 'Leesburg', 'Mount Dora', // The Villages → topic-targeting-gate CONTEXT_PLACE_NAMES (ordinary phrase in prose)
  'Crystal River', 'Homosassa', 'Dade City', 'Wauchula',
  'Avon Park', 'Okeechobee', 'Clewiston', 'Belle Glade', 'Jensen Beach',
  'Hobe Sound', 'Key West', 'Key Largo', 'Islamorada', 'Everglades City',
  'Fort Myers Beach', 'North Fort Myers', 'Ave Maria',
  // Owner ruling 2026-12-17: furthest north served is Palmetto, Parrish, and
  // Duette — Hillsborough County and all six South Hillsborough towns are
  // outside the footprint. ("Riverview Boulevard / Drive / High School" stay
  // exempt via GEO_COMPOUND_EXEMPT_RE.)
  'Hillsborough County', 'Ruskin', 'Apollo Beach', 'Sun City Center', 'Wimauma', 'Gibsonton', 'Riverview',
  'Pasco County', 'Hernando County', 'Citrus County',
  'Marion County', 'Volusia County', 'Brevard County', 'Seminole County',
  'Osceola County', 'Orange County', 'Palm Beach County', 'Martin County',
  'St. Lucie County', 'Indian River County', 'Duval County', 'Leon County',
  'Escambia County', 'Okaloosa County', 'Alachua County', 'Highlands County',
  'Hardee County', 'Glades County', 'Monroe County', 'Sumter County',
  // Major out-of-state metros.
  'Atlanta', 'San Antonio', 'Tucson',
  'Las Vegas', 'Los Angeles', 'San Diego', 'San Francisco', 'Sacramento',
  'Seattle', 'Denver', 'Chicago', 'Detroit', 'Minneapolis', 'St. Louis',
  'Kansas City', 'Nashville', 'Memphis', 'Raleigh', 'Birmingham', 'New Orleans', 'Baton Rouge', 'Louisville', 'Cincinnati',
  'Pittsburgh', 'Philadelphia', 'New York', 'Brooklyn', 'Bronx', 'Manhattan', 'Staten Island', 'Long Island', 'Harlem', 'Baltimore',
  'Virginia Beach', 'Indianapolis', 'Milwaukee', 'Oklahoma City',
  'Tulsa', 'Albuquerque', 'Salt Lake City', 'Honolulu',
  // 2026-08-28 (PR #3549 codex r11): the remaining major US metros. Unique
  // place names only — person-name / common-word metros (Jackson, Lincoln,
  // Madison, Aurora, Mesa, Orange, Buffalo, Arlington, Springfield, Salem,
  // Eugene, …) live in topic-targeting-gate CONTEXT_PLACE_NAMES instead.
  'Columbus', 'Omaha', 'Boise', 'Portland', 'Fort Worth', 'El Paso', 'Anaheim',
  'Bakersfield', 'Fresno', 'Long Beach', 'Oakland', 'San Jose', 'Stockton',
  'Chula Vista', 'Irvine', 'Santa Ana', 'Modesto', 'Santa Rosa', 'Salinas',
  'Santa Barbara', 'Oxnard', 'Palm Springs', 'Escondido', 'Colorado Springs',
  'Fort Collins', 'Boulder', 'Wichita', 'Topeka', 'Lexington', 'Newark',
  'Jersey City', 'Trenton', 'Toledo', 'Akron', 'Dayton', 'Youngstown',
  'Corpus Christi', 'Laredo', 'Lubbock', 'Plano', 'Amarillo', 'Abilene', 'Waco',
  'Midland', 'Odessa', 'Brownsville', 'McAllen', 'Killeen', 'Beaumont',
  'Galveston', 'Spokane', 'Tacoma', 'Bellevue', 'Everett', 'Olympia',
  'Des Moines', 'Cedar Rapids', 'Little Rock', 'Fayetteville', 'Chattanooga',
  'Knoxville', 'Greensboro', 'Durham', 'Winston-Salem', 'Asheville',
  'Chesapeake', 'Norfolk', 'Roanoke', 'St. Paul', 'Anchorage', 'Scottsdale',
  'Tempe', 'Flagstaff', 'Yuma', 'Provo', 'Ogden', 'Cheyenne', 'Billings',
  'Missoula', 'Fargo', 'Sioux Falls', 'Albany', 'Syracuse', 'Hartford',
  'Bridgeport', 'Worcester', 'Huntsville', 'Shreveport', 'Peoria', 'Rockford',
  'Fort Wayne', 'Evansville', 'Grand Rapids', 'Ann Arbor', 'Lansing', 'Flint',
  'Erie', 'Scranton', 'Allentown', 'Harrisburg', 'Wilmington', 'Greenville',
  'Spartanburg', 'Myrtle Beach', 'Santa Fe', 'Las Cruces', 'Nampa', 'Reno',
  'Carson City', 'Green Bay', 'Kenosha',
  // Out-of-footprint localities that CONTAIN a served city name — listed so
  // the topic gate's out-of-area precedence wins over the embedded served
  // match ("Venice Beach pest control" is California, not Venice, FL).
  'Venice Beach', 'Sarasota Springs', 'Palmetto Bay', 'Englewood Cliffs',
  'Laurel Springs',
]);

function outOfAreaCities() {
  let footprint = null;
  try {
    ({ CITY_TO_LOCATION: footprint } = require('../../config/locations'));
  } catch { footprint = null; }
  if (!footprint) return [...OUT_OF_AREA_CITY_CANDIDATES]; // fail closed: full blocklist
  let isNotYetServed = () => false;
  try { ({ isNotYetServedLocality: isNotYetServed } = require('../excluded-localities')); } catch { /* ignore */ }
  return OUT_OF_AREA_CITY_CANDIDATES.filter((c) => !footprint[c.toLowerCase()] || isNotYetServed(c));
}

// "our techs/team/technicians" needs an OPERATION VERB within two words — a
// bare team mention ("our team reviewed Miami termite research") is a
// factual reference, not a service claim.
// Third-person brand claims ("Waves Pest Control is now serving …") assert
// operation exactly like "we serve".
// "call" alone is NOT claim context — "Researchers call Fort Myers an
// early tegu hotspot" is attribution, not a CTA. Only CTA usage counts
// (call us / call Waves / call now|today / call for a quote / give us a
// call).
// The final arm catches SERVICE-KEYWORD framing with no explicit verb —
// "Need mosquito control in Cape Coral?", "Naples pest control guide" —
// SEO/service packaging of an out-of-footprint city is a claim even
// without "we serve". Bare pest words without a service noun ("Miami
// termite research") stay factual and pass.
// Lead nouns chain through conjunctions — "tree and shrub care", "lawn &
// pest control" are single service phrases, not two failed half-matches.
const SERVICE_NOUN_SOURCE = '(?:pest|mosquito|termite|rodent|lawn|tree|shrub|bed.?bugs?|wdo|ants?|fire.?ants?|cockroach(?:es)?|roach(?:es)?|fleas?|ticks?|spiders?|wasps?|hornets?|bees?|rats?|mice|mouse|scorpions?|silverfish|earwigs?|crickets?|wildlife|weeds?|grubs?|chinch.?bugs?)';
// The optional trailing "services/plans/programs" keeps compound phrasings
// like "pest control services in Naples" inside one keyword match — the
// in/near/for context arm anchors right after the keyword.
// Standalone agent/process nouns ("an exterminator in Naples",
// "extermination in Tampa") are packaging keywords on their own — no
// leading service noun required. \b closes both alternatives so the
// keyword can never end mid-word.
const SERVICE_KEYWORD_SOURCE = `(?:${SERVICE_NOUN_SOURCE}(?:\\s*(?:,|and|&|\\/|\\+)\\s*${SERVICE_NOUN_SOURCE})*\\s+(?:control|care|removal|treatment|exterminat\\w+|inspection|service|fertiliz\\w+|maintenance|mowing|aeration|seeding)s?(?:\\s+(?:service|plan|program)s?\\b(?!\\s+guides?\\b))?|exterminat(?:ors?|ions?)\\b|waveguard(?:\\s+(?:membership|plan|program|tier)s?)?\\b)`;
// "serve up"/"serving up" is the editorial idiom ("serving up a
// Naples-vs-Sarasota comparison") — guarded on every serve-form arm.
// offer/provide/deliver assert operation like serve/treat, but ONLY when a
// service-shaped noun is the verb's OBJECT (≤2 modifier words between) —
// "we provide this checklist for Naples homeowners" and "we deliver pest
// research" are editorial; "we provide service in Tampa" is a claim.
// Customer-demand arms ("Our Tampa customers…", "customers in Tampa call
// us…") are claim context, but the demand signal binds to ITS OWN city —
// "Our customers ask about Naples termite research" is an educational topic
// mention, not Naples demand. The city loop treats a clause whose ONLY
// claim context is a demand arm as city-scoped: the blocked city must sit
// inside the demand span itself. Kept as a named source so the loop can
// match spans with the same pattern the claim regex embeds.
const DEMAND_CONTEXT_SOURCE =
  "(?:calls?|questions?|requests?)\\b[^.!?]{0,40}\\bwe (?:get|see|receive)\\b(?:\\s+(?:from|in|across|throughout)\\s+(?:(?!about\\b|regarding\\b|concerning\\b|whether\\b|if\\b|ask\\w*\\b|compar\\w*\\b|call\\w*\\b|text\\w*\\b|contact\\w*\\b|wonder\\w*\\b|says?\\b|tells?\\b|report\\w*\\b|complain\\w*\\b|mention\\w*\\b|discuss\\w*\\b|debat\\w*\\b|research\\b|records?\\b|data\\b|studies\\b|forums?\\b|threads?\\b)[\\w.']+\\s*){1,3}(?!\\s*(?:research|records?|data|studies|forums?|threads?|reports?)\\b))?|we (?:get|see|receive)\\b[^.!?]{0,40}\\b(?:calls?|questions?|requests?|customers?)\\b(?:\\s+about\\s+(?:[\\w-]+\\s+){0,4}?(?=(?:from|in|across|throughout)\\s))?(?:\\s*(?:from|in|across|throughout)\\s+(?:(?!about\\b|regarding\\b|concerning\\b|whether\\b|if\\b|ask\\w*\\b|compar\\w*\\b|call\\w*\\b|text\\w*\\b|contact\\w*\\b|wonder\\w*\\b|says?\\b|tells?\\b|report\\w*\\b|complain\\w*\\b|mention\\w*\\b|discuss\\w*\\b|debat\\w*\\b|research\\b|records?\\b|data\\b|studies\\b|forums?\\b|threads?\\b)[\\w.']+\\s*){1,3}(?!\\s*(?:research|records?|data|studies|forums?|threads?|reports?)\\b))?|(?:calls?|requests?|questions?|inquiries)\\s+(?:from|in|across|throughout)\\s+(?:(?!about\\b)[\\w.']+\\s*){1,3}(?![^.!?]{0,30}\\babout\\b)(?![^.!?]{0,30}\\b(?:trends?|data|research|records?|stud(?:y|ies)|reports?|surveys?|forums?|threads?)\\b)(?=[^.!?]{0,40}\\b(?:waves\\w*|we\\b|our\\b)\\b)|our (?:calls?|requests?|questions?|inquiries)\\b(?:\\s+(?:from|in|across|throughout)\\s+(?:(?!about\\b|regarding\\b|concerning\\b|whether\\b|if\\b|ask\\w*\\b|compar\\w*\\b|call\\w*\\b|text\\w*\\b|contact\\w*\\b|wonder\\w*\\b|says?\\b|tells?\\b|report\\w*\\b|complain\\w*\\b|mention\\w*\\b|discuss\\w*\\b|debat\\w*\\b|research\\b|records?\\b|data\\b|studies\\b|forums?\\b|threads?\\b)[\\w.']+\\s*){1,3}(?!\\s*(?:research|records?|data|studies|forums?|threads?|reports?)\\b))?|(?:(?!(?:serv|treat|cover|visit|spray|inspect|protect|handl|help|offer|provid)\\w*\\s)[\\w.'-]+\\s+){0,3}?(?:customers?|homeowners?|residents?|neighbors?)\\s+(?:\\w+\\s+){0,3}?(?:call|text|contact|ask)s?\\s+(?:us\\b|waves\\w*\\b|our\\s+(?:team|office|techs?|technicians?)\\b)(?:\\s+(?:from|in|across|throughout)\\s+(?:(?!about\\b|regarding\\b|concerning\\b|whether\\b|if\\b|ask\\w*\\b|compar\\w*\\b|call\\w*\\b|text\\w*\\b|contact\\w*\\b|wonder\\w*\\b|says?\\b|tells?\\b|report\\w*\\b|complain\\w*\\b|mention\\w*\\b|discuss\\w*\\b|debat\\w*\\b|research\\b|records?\\b|data\\b|studies\\b|forums?\\b|threads?\\b)[\\w.']+\\s*){1,3}(?!\\s*(?:research|records?|data|studies|forums?|threads?|reports?)\\b))?|(?:waves(?: pest control)?(?:'s|')?)\\s+(?:\\w+\\s+){0,2}?customers\\b(?:\\s+(?:in|from|across|throughout)\\s+(?:(?!about\\b)[\\w.']+\\s*){1,3}(?!\\s*(?:research|records?|data|studies|forums?|threads?|reports?)\\b))?|our\\s+(?:(?!(?:serv|treat|cover|visit|spray|inspect|protect|handl|help|offer|provid)\\w*\\s)[\\w.']+\\s+){0,3}?customers\\b(?:\\s+(?:in|from|across|throughout)\\s+(?:(?!about\\b|regarding\\b|concerning\\b|whether\\b|if\\b|ask\\w*\\b|compar\\w*\\b|call\\w*\\b|text\\w*\\b|contact\\w*\\b|wonder\\w*\\b|says?\\b|tells?\\b|report\\w*\\b|complain\\w*\\b|mention\\w*\\b|discuss\\w*\\b|debat\\w*\\b|research\\b|records?\\b|data\\b|studies\\b|forums?\\b|threads?\\b)[\\w.']+\\s*){1,3}(?!\\s*(?:research|records?|data|studies|forums?|threads?|reports?)\\b))?";

const SERVICE_CLAIM_CONTEXT_RE = new RegExp(
  "\\b(we(?:'re| are|'ll| will| can| could| do| does|'ve| have| has| had)?(?: been)?(?: currently| now| proudly| also| still| \\w+ly)? (?:serv(?:e|es|ed|ing)\\b(?!\\s+up\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:pest|mosquito|termite|rodent|lawn|tree|shrub)\\s+(?:control|care|treatment|service)s?\\b(?!\\s+(?:tips?|advice|research|info\\w*|guides?|facts?|insights?|news|myths?)\\b)))|servic\\w+|treat\\w*(?![^.!?]{0,20}\\b(?:data|research|information|statistics|figures|reports?)\\b(?!\\s*(?:in|near)\\b))|cover\\w*|inspect\\w*|handl\\w+|protect\\w*|visit\\w*|spray\\w*|exterminat\\w+|remov(?:e|es|ed|ing)\\b|eliminat\\w+|get(?:s|ting)? rid of\\b|control(?:s|led|ling)?\\b(?!\\s+(?:panels?|groups?|measures?)\\b)(?!\\s+for\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:termites?|ants?|pests?|mosquito(?:es)?|roach\\w*|cockroach\\w*|rodents?|fleas?|ticks?|weeds?|grubs?|bed.?bugs?|spiders?|wasps?|hornets?|bees?|scorpions?|silverfish|earwigs?|crickets?|mice|rats?|chinch.?bugs?|fire.?ants?|wildlife)\\b))|bring(?:s|ing)?\\b|brought\\b|send(?:s|ing)?\\b|sent\\b|dispatch(?:es|ed|ing)?\\b|fertiliz(?:e|es|ed|ing)\\b|maintain(?:s|ed|ing)?\\b|mow(?:s|ed|ing)?\\b|aerat\\w+\\b|help(?:s|ing|ed)?\\b(?!\\s+(?:[\\w.-]+\\s+){0,2}?(?:you|readers?|homeowners?|residents?)\\s+(?:understand|identify|learn|compare|decide|research|choose|spot)\\b)|manag(?:e|es|ed|ing)\\b(?!\\s+to\\b))"
  + "|we(?:'re| are)? proud to (?:serve|service|treat|cover|protect)\\b"
  + `|${SERVICE_KEYWORD_SOURCE}\\s+(?:is\\s+|are\\s+)?now\\s+available\\s+(?:in|to|for|near|throughout|across)\\b(?![^.!?]{0,40}\\b(?:by|from|through|via|with)\\s+(?:(?:only\\s+)?an?\\s+)?(?:the\\s+county|the\\s+city|the\\s+state|counties|municipalit\\w+|other\\s+(?:compan|provider|firm)\\w*|competitors?|national\\s+chains?|local\\s+(?:compan|provider|firm)\\w*)\\b)|now offering\\b[^.!?]{0,30}?\\b${SERVICE_KEYWORD_SOURCE}\\b(?!\\s+(?:info\\w*|tips?|advice|research|guides?|facts?|resources?|articles?|content|news)\\b)|${SERVICE_KEYWORD_SOURCE}\\s+available\\?[\\s\\S]{0,60}?\\byes\\b`
  + `|${SERVICE_KEYWORD_SOURCE}\\b(?!\\s+(?:tips?|advice|research|guides?|facts?|articles?|content|news)\\b)[^.!?]{0,60}?\\b(?:waves\\s+(?:does|do)\\s+(?:too|the same)|so does waves|as does waves|including waves)\\b|no (?:need|reason) to (?:go without|skip|miss|forgo|forego|risk)\\b(?:(?!\\b(?:diy|do.?it.?yourself|unlicensed|yourself)\\b)[^.!?]){0,30}?\\b${SERVICE_KEYWORD_SOURCE}\\b(?!\\s+(?:guides?|tips?|advice|research|facts?|info\\w*|articles?|checklists?|newsletters?)\\b)(?![^.!?]{0,30}\\b(?:without\\s+a\\s+licen\\w*|without\\s+training|yourself|diy)\\b)`
  + `|(?:services?|plans?|programs?|treatments?)\\s*:\\s*available\\s+(?:in|to|for|near|throughout|across)\\b(?![^.!?]{0,40}\\b(?:by|from|through|via|with)\\s+(?:(?:only\\s+)?an?\\s+)?(?:the\\s+county|the\\s+city|the\\s+state|counties|municipalit\\w+|other\\s+(?:compan|provider|firm)\\w*|competitors?|national\\s+chains?|local\\s+(?:compan|provider|firm)\\w*)\\b)|^\\s*available\\s+(?:in|to|for|near|throughout|across)\\b(?![^.!?]{0,40}\\b(?:by|from|through|via|with)\\s+(?:(?:only\\s+)?an?\\s+)?(?:the\\s+county|the\\s+city|the\\s+state|counties|municipalit\\w+|other\\s+(?:compan|provider|firm)\\w*|competitors?|national\\s+chains?|local\\s+(?:compan|provider|firm)\\w*)\\b)`
  + "|(?:we(?:'ve| have)?|waves(?: pest control)?(?:'s|')?(?: has| have)?)\\s+got\\s+(?:you|your\\s+\\w+)\\s+covered\\b|(?:waves(?: pest control)?(?:'s|')?|we)\\s+(?:has|have)\\s+you\\s+covered\\b"
  + "|(?:we(?:'re| are)?|waves(?: pest control)?(?:'s|')?(?: is| are)?|our (?:team|techs?|technicians?|crews?)(?: is| are)?)\\s*here to help\\b(?!\\s+(?:[\\w.-]+\\s+){0,2}?(?:you|readers?|homeowners?|residents?)\\s+(?:understand|identify|learn|compare|decide|research|choose|spot)\\b)"
  + "|we(?:'re| are|'ll| will|'ve| have)?(?: been)?(?: also| now| currently| proudly| still)? (?:work(?:s|ed|ing)?|operat(?:e|es|ed|ing)) (?:in|throughout|across|around)\\b(?!\\s+(?:\\w+\\s+){0,2}?(?:records?|data|datasets?|research|studies|regulations?|rules|ordinances?|history|archives?|reports?|statistics|literature|documents?|weather|climate|conditions|seasons?|trends?|patterns?)\\b)|\\b(?:and|or)\\s+(?:now\\s+|currently\\s+|also\\s+|still\\s+|\\w+ly\\s+)?(?:work(?:s|ing)?|operat(?:e|es|ing)) (?:in|throughout|across|around)\\b|\\b(?:and|or|but)\\s+(?:now\\s+|currently\\s+|also\\s+|still\\s+|\\w+ly\\s+)?(?:visit|visits|spray|sprays|treat|treats|cover|covers|protect|protects|inspect|inspects|handle|handles|serve|serves|service|services|include|includes|extend|extends|reach|reaches)\\b(?!\\s+up\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:pest|mosquito|termite|rodent|lawn|tree|shrub)\\s+(?:control|care|treatment|service)s?\\b(?!\\s+(?:tips?|advice|research|info\\w*|guides?|facts?|insights?|news|myths?)\\b)))(?!\\s+(?:\\w+\\s+){0,2}?(?:records?|data|datasets?|research|studies|regulations?|rules|ordinances?|history|archives?|reports?|statistics|literature|documents?|weather|climate|conditions|seasons?|trends?|patterns?)\\b)"
  + '|(?:^|,)\\s*(?:now\\s+|currently\\s+|still\\s+|proudly\\s+|also\\s+)?serving\\b(?!\\s+up\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:pest|mosquito|termite|rodent|lawn|tree|shrub)\\s+(?:control|care|treatment|service)s?\\b(?!\\s+(?:tips?|advice|research|info\\w*|guides?|facts?|insights?|news|myths?)\\b)))|(?<!\\bnot\\s)(?<!\\bnever\\s)(?<!\\bstopped\\s)(?:now|currently|still|also) serving\\b(?!\\s+up\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:pest|mosquito|termite|rodent|lawn|tree|shrub)\\s+(?:control|care|treatment|service)s?\\b(?!\\s+(?:tips?|advice|research|info\\w*|guides?|facts?|insights?|news|myths?)\\b)))|proudly serv\\w*\\b(?!\\s+up\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:pest|mosquito|termite|rodent|lawn|tree|shrub)\\s+(?:control|care|treatment|service)s?\\b(?!\\s+(?:tips?|advice|research|info\\w*|guides?|facts?|insights?|news|myths?)\\b)))|our (?:[\\w-]+\\s+){0,3}?(?:(?:service|coverage)\\s+)?(?:areas?|footprints?)(?:\\s*(?=:)|\\s+(?:now\\s+|still\\s+|currently\\s+|also\\s+|proudly\\s+)?(?:includes?|covers?|extends?|reaches?|adds?|added|gained|grew|grows|growing)\\b)|(?:part of|one of|includ(?:ed|ing) in|joins?|joined|joining|added to|adding to|expands? (?:to|into)|expanding (?:to|into)|within|inside)\\s+our (?:(?:service|coverage)\\s+)?(?:areas?|footprints?)\\b|our (?:[\\w-]+\\s+){0,3}?coverage\\s+(?:now\\s+)?(?:includes?|covers?|extends?|reaches?|adds?|added|grew|grows|growing)\\b(?![^.!?]{0,30}\\b(?:research|data|studies|statistics|reports?|records?|information|info|topics?)\\b)|(?:is|are)\\s+not\\s+(?:excluded|omitted|left out)\\s+from\\s+our (?:(?:service|coverage)\\s+)?(?:areas?|footprints?)\\b|(?:is|are|lies?|sits?|falls?|remains?|stays?)\\s+(?:now\\s+|currently\\s+|proudly\\s+|still\\s+)?in\\s+our (?:(?:service|coverage)\\s+)?(?:areas?|footprints?)\\b|(?:is|are)\\s+(?:now\\s+|also\\s+|officially\\s+|currently\\s+|still\\s+|proudly\\s+)?(?:(?:a|our|one of our|among our)\\s+)?(?:newest\\s+)?(?:service|coverage)\\s+(?:areas?|footprints?)\\b|your (?:\\w+\\s+){0,2}(?:home|house|lawn|yard|property)'
  + '|call (?:us\\b|waves\\b|now\\b|today\\b|ahead\\b|for (?:a |your )?(?:free )?(?:quote|estimate|inspection))(?![^.!?]{0,40}\\b(?:tips?|advice|research|guides?|facts?|resources?|articles?|content|news)\\b)|give us a call|(?:schedule|book(?:ing)?)\\b(?![^.!?]{0,50}\\bwith\\s+(?:another|other|a different|any|that|your current)\\s+(?:compan|provider|firm|exterminator)\\w*)(?![^.!?]{0,60}\\b(?:contact|call|hire|choose|find|use)\\s+(?:a\\s+|an\\s+|your\\s+)?(?:local|nearby|area|another|different|licensed)\\s+(?:provider|compan(?:y|ies)|firm|exterminator|pro(?:fessional)?)s?\\b)(?![^.!?]{0,60}\\b(?:we|waves\\w*)\\s+(?:do not|don\'?t|does not|doesn\'?t|cannot|can\'?t|won\'?t)\\b)'
  + "|(?<!\\bno\\s+(?:(?!(?:wonder|one|doubt|matter|surprise|question|denying|kidding|contracts?|obligations?|hassle|costs?|fees?|catch|just)\\s)[\\w']+\\s+){0,2})(?<!\\bnot\\s+(?:(?!(?:just|only)\\s)[\\w']+\\s+){0,2})(?:our|waves(?: pest control)?(?:'s|')?) (?:[\\w-]+ ){0,3}?(?:technicians?|techs?|team|routes?|trucks?|vans?|crews?|offices?|branch(?:es)?|plans?|programs?|memberships?|pros?|specialists?|experts?|applicators?|staff|inspectors?)(?:\\s+(?!not\\b|never\\b)\\w+){0,4}\\s+(?:open(?:s|ed|ing)?\\b(?!\\s+(?:the|a|an)\\b)|operational\\b|offer(?:s|ed|ing)?\\b|provid(?:e|es|ed|ing)\\b|deliver(?:s|ed|ing)?\\b|control(?:s|led|ling)?\\b(?!\\s+(?:panels?|groups?|measures?)\\b)(?!\\s+for\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:termites?|ants?|pests?|mosquito(?:es)?|roach\\w*|cockroach\\w*|rodents?|fleas?|ticks?|weeds?|grubs?|bed.?bugs?|spiders?|wasps?|hornets?|bees?|scorpions?|silverfish|earwigs?|crickets?|mice|rats?|chinch.?bugs?|fire.?ants?|wildlife)\\b))|available (?:in|throughout|across|to|for|near)\\b|includ(?:e|es|ed|ing)\\b|help(?:s|ing|ed)?\\b(?!\\s+(?:[\\w.-]+\\s+){0,2}?(?:you|readers?|homeowners?|residents?)\\s+(?:understand|identify|learn|compare|decide|research|choose|spot)\\b)|get(?:s|ting)? rid of\\b|extend(?:s|ed|ing)? (?:to|into)\\b|reach(?:es|ed|ing)?\\b|exterminat\\w+\\b|remov(?:e|es|ed|ing)\\b|eliminat\\w+\\b|proud to (?:serve|service|treat|cover|protect)\\b|treat(?:s|ing|ed)?\\b|serv(?:e|es|ed)\\b(?!\\s+up\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:pest|mosquito|termite|rodent|lawn|tree|shrub)\\s+(?:control|care|treatment|service)s?\\b(?!\\s+(?:tips?|advice|research|info\\w*|guides?|facts?|insights?|news|myths?)\\b)))|serving\\b(?!\\s+up\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:pest|mosquito|termite|rodent|lawn|tree|shrub)\\s+(?:control|care|treatment|service)s?\\b(?!\\s+(?:tips?|advice|research|info\\w*|guides?|facts?|insights?|news|myths?)\\b)))|servic\\w+|cover(?:s|ing|ed)?\\b|visit(?:s|ing|ed)?\\b|inspect(?:s|ing|ed)?\\b|handl(?:e|es|ing|ed)\\b|spray(?:s|ing|ed)?\\b|run(?:s|ning)?\\b|protect(?:s|ing|ed)?\\b|work(?:s|ing|ed)? (?:in|throughout|across|around)|operat(?:e|es|ing|ed)? (?:in|throughout|across|around))"
  + '|same.day|we offer|free (?:quote|estimate|inspection)|' + DEMAND_CONTEXT_SOURCE + '|^\\s*(?:and |but |yet )?(?:also |now |still |currently )?(?:includes?|covers?|extends? (?:to|into)|reaches?|serves?|services?|treats?|visits?|sprays?|inspects?|protects?|handles?|helps?|works? (?:in|throughout|across|around)|operates? (?:in|throughout|across|around))\\b(?!\\s*:)(?!\\s+up\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:pest|mosquito|termite|rodent|lawn|tree|shrub)\\s+(?:control|care|treatment|service)s?\\b(?!\\s+(?:tips?|advice|research|info\\w*|guides?|facts?|insights?|news|myths?)\\b)))(?![^.!?]{0,30}\\b(?:data|research|weather|statistics|figures|information|charts?|tables?|topics?|sources?|studies)\\b)'
  + "|(?:we|waves(?: pest control)?|waveguard)(?:'re| are|'ll| will| can| could| do| does|'ve| have| has| had)?(?: been)?(?: currently| now| proudly| also| still)? (?:offer|provid|deliver)\\w*\\s+(?:(?!(?:research|information|info|advice|guidance|tips|insights?|education|educational|resources?|articles?|guides?|content|news|about|on|regarding|of|for|to)\\b)[a-z-]+\\s+){0,2}?(?:(?:pest|mosquito|termite|rodent|lawn|tree|shrub|bed.?bugs?|wdo)\\s+)?(?:control|care|treatment|service|plan|program|inspection|removal|exterminat|waveguard)\\w*\\b(?!\\s+(?:(?!(?:and|or|nor|plus|as)\\b)[\\w-]+\\s+){0,4}?(?:research|information|info|advice|guidance|tips|insights?|education|educational|resources?|articles?|guides?|content|news|facts?|myths?|history|reviews?|explainers?|breakdowns?|roundups?|comparisons?|checklists?|overviews?|overviews?|checklists?|comparisons?|roundups?|director(?:y|ies)|summar(?:y|ies)|glossar(?:y|ies)|calendars?|faqs?)\\b)"
  // Editorial-FIRST mixed objects ("we provide pest control advice and
  // services in Naples") — an in/near-anchored "…services in <place>" after
  // a first-person/brand offer verb is an operating claim no matter what
  // editorial noun sits between.
  + "|(?:we|waves(?: pest control)?|waveguard)(?:'re| are|'ll| will| can| could| do| does|'ve| have| has| had)?(?: been)?(?: currently| now| proudly| also| still)? (?:offer|provid|deliver)\\w*\\b(?:(?!\\b(?:about|regarding|concerning|on|for|director(?:y|ies)|lists?|overview|roundup|comparison|index|map)\\b)[^.!?;]){0,40}?\\bservices?\\s+(?:in|near|throughout|across)\\b(?![^.!?]{0,30}\\bguides?\\b)"
  + `|(?<!\\b(?:can't|cannot|can not|won't|will not|don't|do not|doesn't|does not|couldn't|could not|shouldn't|should not|never|unable to|no way to|no)\\s+)(?:need|get|find|book|schedule|call|text|contact|looking for|searching for)\\b(?!\\s+(?:the|your|their|a|an)?\\s*(?:county|city|state|municipalit\\w+|extension|health\\s+departments?)\\b)(?!\\s+(?:a\\s+|an\\s+|your\\s+)?(?:local|nearby|area|another|different|licensed)\\b[^.!?]{0,30}?\\b(?:provider|compan(?:y|ies)|firm|exterminator|pro(?:fessional)?)s?\\b)(?:(?!\\babout\\b)[^.!?]){0,30}?\\b${SERVICE_KEYWORD_SOURCE}\\b(?!\\s+(?:tips?|advice|research|guides?|facts?|resources?|articles?|content|news)\\b)(?![^.!?]{0,40}\\bwith\\s+(?:another|other|a different|any|that|your current)\\s+(?:compan|provider|firm|exterminator)\\w*)(?![^.!?]{0,60}\\b(?:contact|call|hire|choose|find|use)\\s+(?:a\\s+|an\\s+|your\\s+)?(?:local|nearby|area|another|different|licensed)\\s+(?:provider|compan(?:y|ies)|firm|exterminator|pro(?:fessional)?)s?\\b)(?![^.!?]{0,60}\\b(?:we|waves\\w*)\\b[^.!?]{0,20}?\\b(?:do not|don'?t|does not|doesn'?t|cannot|can'?t|won'?t)\\b)`
  // A short punctuation-free segment built around the keyword is a bare
  // packaging TITLE/META ("Cape Coral pest control services") — prose
  // sentences carry terminal punctuation and never match the anchored form.
  + `|^(?:(?!\\b(?:not|no|never|unavailable|unserved|isn|aren|without|guides?|compar\\w+|vs)\\b)(?:[^.!?]|(?<=\\bSt)\\.|(?<=\\bFt)\\.|(?<=\\bMt)\\.)){0,25}${SERVICE_KEYWORD_SOURCE}(?!(?:\\s+(?:service|plan|program)s?)?\\s+(?:guides?|research|information|info|advice|tips|insights?|education|resources?|articles?|content|news|myths?|history|checklists?|facts?|overviews?|comparisons?|roundups?|reviews?|breakdowns?|explainers?|faqs?)\\b)(?:(?!\\b(?:not|no|never|unavailable|unserved|isn|aren|research|guides?|tips?|facts?|advice|studies|myths?|history|checklists?|overviews?|faqs?)\\b)[^.!?]){0,25}$`
  + `|\\b(?<!\\b(?:about|regarding|concerning|on)\\b[^.!?]{0,20})(?<!\\bcompar\\w+\\b[^.!?]{0,25})(?<!\\b(?:director(?:y|ies)|lists?|overview|roundup|comparison|index|map)\\s+of\\b[^.!?]{0,20})(?<!\\bguides?\\s+to\\b[^.!?]{0,20})(?<!\\b(?:contact|call|hire|choose|find|use)\\s+(?:a\\s+|an\\s+|your\\s+)?(?:local|nearby|area|another|different|licensed)\\s+(?:provider|compan(?:y|ies)|firm|exterminator|pro(?:fessional)?)s?\\b[^.!?]{0,25})(?<!\\b(?:provid|offer|deliver)\\w*\\b[^.!?]{0,30}\\bfor\\b[^.!?]{0,20})(?<!\\b(?:competitors?|other\\s+(?:compan|provider|firm)\\w*|national\\s+chains?|local\\s+(?:compan|provider|firm)\\w*|the\\s+county|the\\s+city|the\\s+state|counties|municipalit\\w+)\\b[^.!?]{0,25})(?<!\\bno\\s+(?:(?!(?:wonder|one|doubt|matter|surprise|question|denying|kidding|contracts?|obligations?|hassle|costs?|fees?|catch|just)\\s)[\\w']+\\s+){0,2})(?<!\\bnot\\s+(?:(?!(?:just|only)\\s)[\\w']+\\s+){0,2})(?<!\\bnever\\s)(?<!\\bwithout\\s)(?<!\\blocal\\s)(?<!\\bnearby\\s)(?<!\\bdiy\\s)${SERVICE_KEYWORD_SOURCE}\\s+(?:in|near|for|quotes?|plans?|company|companies|available)\\b(?![^.!?]{0,40}\\b(?:includ\\w+\\s+(?:national|local|regional|many|several|other)|national\\s+chains?)\\b)(?![^.!?]{0,40}\\b(?:without\\s+a\\s+licen\\w*|without\\s+training|yourself|diy)\\b)(?![^.!?]{0,40}\\bwith\\s+(?:another|other|a different|any|that|your current)\\s+(?:compan|provider|firm|exterminator)\\w*)(?![^.!?]{0,60}\\b(?:contact|call|hire|choose|find|use)\\s+(?:a\\s+|an\\s+|your\\s+)?(?:local|nearby|area|another|different|licensed)\\s+(?:provider|compan(?:y|ies)|firm|exterminator|pro(?:fessional)?)s?\\b)(?![^.!?]{0,60}\\b(?:we|waves\\w*)\\b[^.!?]{0,20}?\\b(?:do not|don'?t|does not|doesn'?t|cannot|can'?t|won'?t)\\b)(?![^.!?]{0,30}\\b(?:is|are|was|were|has|have|be|may|might|can|could|will|would|should|must|costs?|varies|vary|differs?|depends?|remains?|tends?|requires?|use[sd]?|using|rel(?:y|ies|ied)|charge[sd]?|charging|follow(?:s|ed)?|recommend(?:s|ed)?|report(?:s|ed)?|typically|often|usually|commonly|generally|research|guides?|tips?|advice|facts?|studies|myths?|history|checklists?|overviews?|faqs?)\\b(?!(?:\\s+(?!(?:not|no|never|rarely|hardly)\\b)[a-z]+){0,2}?\\s+(?:(?:available|offered|provided|book(?:ed|able)?|scheduled|requested|reserved)\\b(?!\\s+(?:around|during|before|after|when|while)\\b)(?![^.!?]{0,40}\\b(?:by|from|through|via|with)\\s+(?:(?:only\\s+)?an?\\s+)?(?:the\\s+county|the\\s+city|the\\s+state|counties|municipalit\\w+|other\\s+(?:compan|provider|firm)\\w*|competitors?|national\\s+chains?|local\\s+(?:compan|provider|firm)\\w*)\\b)|(?:handled|performed|managed|covered|treated|serviced|delivered|done)\\s+by\\s+(?:waves|us|our)\\b|(?:where|how|why)\\s+(?:we|waves\\w*|our\\s+(?:team|techs?|crews?))\\s+(?:operat|work|serv|treat|cover|spray)\\w*\\b|(?:where|how|why)\\s+(?:we|waves\\w*)\\s+are\\s+(?:available|active|operational)\\b)))`
  // "Our pest control services guide explains…" is editorial packaging of
  // CONTENT, not of service — the guide-compound lookahead mirrors the
  // keyword suffix's own guard.
  + `|(?:your|our)\\s+(?:(?!(?:guides?|about|regarding|lists?|overview|roundup|comparisons?|reviews?)\\b)\\w+\\s+){0,2}?${SERVICE_KEYWORD_SOURCE}\\b(?!(?:\\s+(?:service|plan|program)s?)?\\s+(?:guides?|advice|research|information|info|tips|insights?|education|resources?|articles?|content|news|facts?|myths?|history|overviews?|checklists?|comparisons?|roundups?|reviews?|explainers?|breakdowns?|faqs?)\\b)(?![^.!?]{0,30}\\b(?:depends?|varies|vary|differs?|costs?|requires?|tends?|remains?)\\b)`
  + "|(?<!\\bno\\s+(?:(?!(?:wonder|one|doubt|matter|surprise|question|denying|kidding|contracts?|obligations?|hassle|costs?|fees?|catch|just)\\s)[\\w']+\\s+){0,2})(?<!\\bnot\\s+(?:(?!(?:just|only)\\s)[\\w']+\\s+){0,2})\\b(?:waves\\w*|waveguard|(?:our|this|the)\\s+(?:\\w+\\s+){0,2}?(?:service|plan|program|membership|treatment)s?)\\b[^.!?]{0,20}?\\b(?:is|are)\\s+(?:now\\s+)?available\\s+(?:in|throughout|across|to|for|near)\\b"
  + "|(?:we|waves(?: pest control)?(?:'s|')?)\\s+(?:run|runs|running|have|has|had|operate|operates)\\s+(?:\\w+\\s+){0,4}?(?:routes?|offices?|branch(?:es)?|locations?|storefronts?)\\b"
  + "|(?:add(?:s|ed|ing)?|welcom(?:e|es|ed|ing))\\b[^.!?]{0,30}?\\bto our (?:(?:service|coverage)\\s+)?(?:areas?|footprints?)\\b|(?:expand(?:s|ed|ing)?|extend(?:s|ed|ing)?|grew|grow(?:s|ing)?)\\s+our (?:(?:service|coverage)\\s+)?(?:areas?|footprints?)\\s+(?:to|into)\\b"
  + "|(?:waves(?: pest control)?|waveguard)\\s+(?:is |are |can |could |will |do |does |has |have |had )?(?:been )?(?:now |proudly |also |currently |still )?(?:serv(?:e|es|ed)\\b(?!\\s+up\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:pest|mosquito|termite|rodent|lawn|tree|shrub)\\s+(?:control|care|treatment|service)s?\\b(?!\\s+(?:tips?|advice|research|info\\w*|guides?|facts?|insights?|news|myths?)\\b)))|serving\\b(?!\\s+up\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:pest|mosquito|termite|rodent|lawn|tree|shrub)\\s+(?:control|care|treatment|service)s?\\b(?!\\s+(?:tips?|advice|research|info\\w*|guides?|facts?|insights?|news|myths?)\\b)))|servic\\w+|treat(?:s|ed|ing)?|cover(?:s|ed|ing)?|exterminat\\w+|remov(?:e|es|ed|ing)\\b|eliminat\\w+|visit(?:s|ed|ing)?\\b|spray(?:s|ed|ing)?\\b|inspect\\w*|handl\\w+|protect\\w*|get(?:s|ting)? rid of\\b|control(?:s|led|ling)?\\b(?!\\s+(?:panels?|groups?|measures?)\\b)(?!\\s+for\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:termites?|ants?|pests?|mosquito(?:es)?|roach\\w*|cockroach\\w*|rodents?|fleas?|ticks?|weeds?|grubs?|bed.?bugs?|spiders?|wasps?|hornets?|bees?|scorpions?|silverfish|earwigs?|crickets?|mice|rats?|chinch.?bugs?|fire.?ants?|wildlife)\\b))|bring(?:s|ing)?\\b|brought\\b|send(?:s|ing)?\\b|sent\\b|dispatch(?:es|ed|ing)?\\b|fertiliz(?:e|es|ed|ing)\\b|maintain(?:s|ed|ing)?\\b|mow(?:s|ed|ing)?\\b|aerat\\w+\\b|help(?:s|ing|ed)?\\b(?!\\s+(?:[\\w.-]+\\s+){0,2}?(?:you|readers?|homeowners?|residents?)\\s+(?:understand|identify|learn|compare|decide|research|choose|spot)\\b)|manag(?:e|es|ed|ing)\\b(?!\\s+to\\b)|control(?:s|led|ling)?\\b(?!\\s+(?:panels?|groups?|measures?)\\b)(?!\\s+for\\b(?!\\s+(?:[\\w-]+\\s+){0,2}?(?:termites?|ants?|pests?|mosquito(?:es)?|roach\\w*|cockroach\\w*|rodents?|fleas?|ticks?|weeds?|grubs?|bed.?bugs?|spiders?|wasps?|hornets?|bees?|scorpions?|silverfish|earwigs?|crickets?|mice|rats?|chinch.?bugs?|fire.?ants?|wildlife)\\b))|includ(?:e|es|ed|ing)\\b(?![^.!?]{0,30}\\b(?:data|research|weather|statistics|figures|information|charts?|tables?|topics?|sources?|studies)\\b)|proud to (?:serve|service|treat|cover|protect)\\b|work(?:s|ed|ing)? (?:in|throughout|across|around)|operat(?:es|ed|ing)? (?:in|throughout|across|around))"
  + "|(?:is|are|has been|have been) (?:proudly |now |regularly )?(?:covered|served|serviced|treated|protected|inspected|sprayed|visited|handled|controlled|maintained) by (?:our (?:team|techs?|technicians?|crews?)|waves(?: pest control)?(?:'s|')?)"
  + "|we(?:'re| are) (?:now |also |still |currently )?available (?:in|throughout|across|to|for|near)\\b"
  + `|(?<!\\bno\\s+(?:(?!(?:wonder|one|doubt|matter|surprise|question|denying|kidding|contracts?|obligations?|hassle|costs?|fees?|catch|just)\\s)[\\w']+\\s+){0,2})(?<!\\bnot\\s+(?:(?!(?:just|only)\\s)[\\w']+\\s+){0,2})${SERVICE_KEYWORD_SOURCE}\\s+(?:is|are|can be|may be)\\s+(?:now\\s+)?(?:available|offered|provided|booked|bookable|scheduled|requested|reserved)\\b(?:\\s*(?:to|for|in|near|throughout|across)\\b)?(?![^.!?]{0,40}\\b(?:by|from|through|via|with)\\s+(?:(?:only\\s+)?an?\\s+)?(?:the\\s+county|the\\s+city|the\\s+state|counties|municipalit\\w+|other\\s+(?:compan|provider|firm)\\w*|competitors?|national\\s+chains?|local\\s+(?:compan|provider|firm)\\w*)\\b)(?![^.!?]{0,40}\\b(?:by|from|through|via|with)\\s+(?:(?:only\\s+)?an?\\s+)?(?:the\\s+county|the\\s+city|the\\s+state|counties|municipalit\\w+|other\\s+(?:compan|provider|firm)\\w*|competitors?|national\\s+chains?|local\\s+(?:compan|provider|firm)\\w*)\\b))\\b`,
  'i',
);

// Fabricated-tenure hard gate (owner brand rule — founded 2024): any
// years/decades-of-experience phrasing is a false claim regardless of the
// number. Deterministic backstop to the prompt's BRAND FACTS ban.
const TENURE_CLAIM_RE = /\b(?:over |more than |nearly |almost )?(?:\d{1,2}\+?\s+years?|(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|twenty-five|thirty)\s+years?|a decade|decades?)\s+(?:of\s+)?(?:\w+\s+){0,4}?(?:experience|expertise|know-?how|in business|in the industry|serving\b)/i;
// Company-history fabrications: "serving Sarasota since 2012", "founded in
// 2010", "family-owned since 1998". Scoped to COMPANY context so factual
// regulatory/history copy ("since 2019, Florida has required…") passes.
// Every year EXCEPT 2024 blocks: pre-2024 inflates tenure, post-2024
// ("founded in 2025") is a false company history in the other direction.
// 2024 — the truthful founding year — stays allowed so honest copy
// ("family-owned since 2024") never parks.
const TENURE_SINCE_RE = /\b(?:serving\b[^.!?]{0,40}?|in business\b[^.!?]{0,20}?|family[- ]owned\b[^.!?]{0,20}?|trusted\b[^.!?]{0,30}?|established\b[^.!?]{0,15}?|founded\b[^.!?]{0,15}?)since (?:19\d\d|20[01]\d|202[0-35-9])\b|\b(?:founded|established) in (?:19\d\d|20[01]\d|202[0-35-9])\b/i;

function tenureClaimFinding(text) {
  const s = String(text || '');
  const m = s.match(TENURE_CLAIM_RE) || s.match(TENURE_SINCE_RE);
  if (!m) return null;
  return finding('P0', 'TENURE_CLAIM', `Draft contains a tenure/company-history claim ("${m[0].trim()}") — Waves was founded in 2024; any earlier tenure or founding figure is fabricated (owner hard rule).`);
}

// Raw markdown pipe table detector — single source of truth for the
// owner rule 2026-08-27 (tabular data renders via <ComparisonTable>, never
// a raw GFM table: unstyled prose + bypasses the comparison gate's honesty
// regime). Consumed by content-quality-gate's no_raw_markdown_tables hard
// check AND enforced here so the manual /blog/:id/publish-astro lane
// (which runs guardrails but not the quality gate) can't ship one.
// Signature: a delimiter row (only pipes/dashes/colons/spaces, 2+ dashes,
// at least one pipe) directly under a pipe header row; blockquote prefixes
// are stripped first so quoted tables still count. Prose pipes and plain
// --- dividers never form the pair.
// Blank everything Markdown never renders — HTML/MDX comments, fenced code
// (CommonMark fences: ≤3 leading spaces, same marker char, closing run at
// least as long as the opener, marker-only close), inline code spans, and
// indented code (top-level 4-space indent; inside a list item only 4+ past
// the item's content column — a table indented as a list child block is
// live content). Blockquote prefixes are stripped; newlines are preserved
// so line-based scanners stay aligned. Single source for the table scanner
// below AND the completion gate's CTA-link extraction.
// Inline code-SPAN matcher, shared by pass 1 (a comment delimiter inside a
// span is code, not a comment opener) and pass 2 (span masking). A span
// never crosses a BLANK line, an ATX heading, or a THEMATIC BREAK — each
// interrupts the paragraph, so inline code cannot continue across it. A
// backslash-ESCAPED backtick (odd run) cannot OPEN a span.
const SPAN_RE_SOURCE = '(?<!(?<!\\\\)(?:\\\\\\\\)*\\\\)(?<!`)(`+)(?!`)(?:(?!\\n[ \\t]*\\n)(?!\\n {0,3}(?:> {0,3}(?=>)|> ?)* {0,3}#{1,6}(?:[ \\t\\r\\n]|$))(?!\\n {0,3}(?:> {0,3}(?=>)|> ?)* {0,3}(?:(?:\\*[ \\t]*){3,}|(?:-[ \\t]*){3,}|(?:_[ \\t]*){3,})(?:\\r?\\n|$))[\\s\\S])*?(?<!`)\\1(?!`)';

// Container openers INTERRUPT a paragraph (CommonMark: no blank line
// needed), so a span can never pair across a line that DEEPENS the quote
// context, or across a LIST-ITEM opener (a bullet item, or an ordered item
// numbered 1 — the only ordered form that can interrupt — with non-blank
// content). The reverse (a quoted span continuing onto a shallower or
// unquoted line) is lazy continuation and stays a single paragraph.
// Checked as a match guard: the regex cannot see the opening line's depth,
// so a crossing candidate is simply left unpaired (its content stays
// visible — fail closed).
function spanCrossesBlockBoundary(whole, start, matched) {
  if (!matched.includes('\n')) return false;
  const prefixOf = (line) => (line.match(/^ {0,3}(?:> {0,3}(?=>)|> ?)*/) || [''])[0];
  const lineStart = whole.lastIndexOf('\n', start - 1) + 1;
  const openLineEnd = whole.indexOf('\n', start);
  const openDepth = (prefixOf(whole.slice(lineStart, openLineEnd === -1 ? undefined : openLineEnd)).match(/>/g) || []).length;
  // Subsequent lines are judged on their FULL source text (the match may
  // end mid-line at the closing run — a fence candidate's validity depends
  // on the info string beyond it).
  const matchEnd = start + matched.length;
  let nl = whole.indexOf('\n', start);
  while (nl !== -1 && nl < matchEnd) {
    const ls = nl + 1;
    const le = whole.indexOf('\n', ls);
    const line = whole.slice(ls, le === -1 ? undefined : le);
    const prefix = prefixOf(line);
    if ((prefix.match(/>/g) || []).length > openDepth) return true;
    const content = line.slice(prefix.length);
    // A marker whose content is only pipes/colons/dashes ("- | -") is a
    // table DELIMITER row shape, not a list interrupt — the table scanner
    // owns those lines at block level.
    if (/^ {0,3}(?:[-*+]|1[.)])[ \t]+\S/.test(content)
      && !/^ {0,3}(?:[-*+]|1[.)])[ \t]+[|:\- \t]+$/.test(content)) return true;
    // A VALID fence-opener line (3+ run at line start; a backtick fence's
    // info string carries no backtick) interrupts the paragraph and opens
    // a fenced block — the run belongs to the fence pass, so a span can
    // neither cross it nor close on it.
    const fenceOpen = content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceOpen && !(fenceOpen[1][0] === '`' && fenceOpen[2].includes('`'))) return true;
    nl = le;
  }
  return false;
}

function blankNonRenderedMarkdownWithDepths(text) {
  const raw = String(text || '');
  // Pass 1 — comments and <pre> (whole-text, newline-preserving). A
  // delimiter that sits INSIDE an inline code span renders as code
  // (`\u0060<!--\u0060 … \u0060-->\u0060`), so span intervals are computed on the raw
  // text first and such matches are left for the span pass.
  const spanIntervals = [];
  const spanScan = new RegExp(SPAN_RE_SOURCE, 'g');
  let sm;
  while ((sm = spanScan.exec(raw)) !== null) {
    if (!spanCrossesBlockBoundary(raw, sm.index, sm[0])) spanIntervals.push([sm.index, sm.index + sm[0].length]);
  }
  // …and FENCED regions likewise: a delimiter inside a fence is code. A
  // rough line scan suffices here — pass 3 remains the fence authority for
  // masking — but its intervals still END with their container (same
  // posture as pass 3): a fence opened inside a blockquote or list item
  // stops at a non-blank line outside that container, so a comment AFTER
  // the container is stripped, never treated as fenced.
  const fenceIntervals = [];
  {
    let pos = 0; let openCh = null; let openLen = 0; let start = 0; let openDepth = 0; let openListIndent = 0;
    // Ambient (unquoted) list tracking, mirroring pass 3's rules: a fence
    // opened on a list CONTINUATION line ("- item" then "  ~~~") scopes to
    // that item's content column too, not just fences whose own line
    // carries the marker.
    let ambientListIndent = 0; let ambientListDepth = 0; let prevBlank = true;
    for (const line of raw.split('\n')) {
      const quotePrefix = (line.match(/^ {0,3}(?:> {0,3}(?=>)|> ?)*/) || [''])[0];
      const depth = (quotePrefix.match(/>/g) || []).length;
      // The prefix consumes leading spaces even with NO ">" markers — only
      // strip it when it actually carries quote depth, so list-content
      // indentation survives the container-exit comparison below.
      const strippedLine = depth > 0 ? line.slice(quotePrefix.length) : line;
      const blank = strippedLine.trim() === '';
      const indent = (strippedLine.match(/^ */) || [''])[0].length;
      if (openCh && !blank && (depth < openDepth || indent < openListIndent)) {
        fenceIntervals.push([start, Math.max(start, pos - 1)]);
        openCh = null;
      }
      if (openCh) {
        const close = strippedLine.match(/^ *(`{3,}|~{3,})\s*$/);
        if (close && close[1][0] === openCh && close[1].length >= openLen) { fenceIntervals.push([start, pos + line.length]); openCh = null; }
      } else {
        // A fence may open DIRECTLY as list-item content ("- ~~~html").
        const marker = strippedLine.match(/^ *(?:[-*+]|\d+[.)])\s+/);
        const markerIndent = marker ? (marker[0].match(/^ */) || [''])[0].length : 0;
        // The ambient list column applies at ITS quote depth — leaving the
        // quote ends a quoted list; markers at any depth (quote-relative)
        // set both the column and the depth.
        if (!blank && depth < ambientListDepth) { ambientListIndent = 0; ambientListDepth = 0; }
        if (marker && markerIndent <= (depth === ambientListDepth ? ambientListIndent : 0) + 3) {
          ambientListIndent = marker[0].length;
          ambientListDepth = depth;
        } else if (!blank && depth === ambientListDepth && indent < ambientListIndent && prevBlank) ambientListIndent = 0;
        const afterMarker = marker ? strippedLine.slice(marker[0].length) : strippedLine;
        const opener = strippedLine.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
          || (marker ? afterMarker.match(/^ *(`{3,}|~{3,})(.*)$/) : null);
        if (opener && !(opener[1][0] === '`' && opener[2].includes('`'))) {
          // A dedented fence itself ends the ambient list (pass-3 posture).
          if (!marker && depth === ambientListDepth && indent < ambientListIndent) ambientListIndent = 0;
          openCh = opener[1][0]; openLen = opener[1].length; start = pos;
          openDepth = depth;
          // The list column is QUOTE-RELATIVE (indent above is computed on
          // the quote-stripped line): a fence opened as list-item content
          // ("> - ~~~"), or on a CONTINUATION line of a quoted or unquoted
          // item ("> - item" then ">   ~~~"), still ends when content
          // dedents out of the item.
          openListIndent = marker ? marker[0].length : (depth === ambientListDepth ? ambientListIndent : 0);
        }
        prevBlank = blank;
      }
      pos += line.length + 1;
    }
    if (openCh) fenceIntervals.push([start, raw.length]);
  }
  // …and QUOTED ATTRIBUTE VALUES inside HTML tags: a "<!--" inside
  // `<span title="<!--">` is ordinary attribute text, not a comment opener —
  // treating it as one would blank live content through to a later "-->".
  // Tags are matched quote-aware (a quoted value may contain ">").
  const attrIntervals = [];
  {
    const tagScan = /<\/?[a-zA-Z][\w-]*(?:"[^"]*"|'[^']*'|[^>"'])*>/g;
    const quoted = /"[^"]*"|'[^']*'/g;
    let tm;
    while ((tm = tagScan.exec(raw)) !== null) {
      let qm;
      quoted.lastIndex = 0;
      while ((qm = quoted.exec(tm[0])) !== null) attrIntervals.push([tm.index + qm.index, tm.index + qm.index + qm[0].length]);
    }
  }
  const inSpan = (pos) => spanIntervals.some(([a, b]) => pos >= a && pos < b)
    || fenceIntervals.some(([a, b]) => pos >= a && pos < b)
    || attrIntervals.some(([a, b]) => pos >= a && pos < b);
  // An UNTERMINATED "<!--" comments out everything through EOF (CommonMark
  // HTML block type 2 ends only at "-->"). A PROTECTED opener (inside a
  // span, fence, or quoted attribute) must not CONSUME what follows it —
  // scanning resumes right after the protected opener token so a later
  // REAL comment in the same stretch is still stripped.
  let afterComments = '';
  {
    // MDX comments tolerate whitespace inside the braces ({ /* x */ }) —
    // the same span blankComments matches, so callers that dropped that
    // fence-blind pre-pass (Codex #3646 r33/r37) lose no coverage.
    const commentRe = /<!--[\s\S]*?(?:-->|$)|\{\s*\/\*[\s\S]*?\*\/\s*\}|<pre\b[\s\S]*?<\/pre\s*>/gi;
    let last = 0;
    let cm;
    while ((cm = commentRe.exec(raw)) !== null) {
      if (inSpan(cm.index)) {
        commentRe.lastIndex = cm.index + (raw.startsWith('{/*', cm.index) ? 3 : 4);
        continue;
      }
      afterComments += raw.slice(last, cm.index) + cm[0].replace(/[^\n]/g, '');
      last = cm.index + cm[0].length;
    }
    afterComments += raw.slice(last);
  }
  // Pass 2 — inline code spans (any backtick-run length, possibly across
  // lines), masked BEFORE fences so a span opened after prose can close at a
  // line-start run ("See ```\n…\n``` here"). A span never OPENS on a VALID
  // fence-opener line (a ≤3-space-indented 3+ run at line start) — that
  // line is left for the fence pass. A REJECTED backtick-fence candidate
  // (info string contains a backtick) is reprocessed by CommonMark as
  // inline content, so its run CAN open a span. A span never crosses a
  // BLANK line — inline code resolves within its paragraph, so an
  // unmatched backtick before a blank line cannot pair with one in a later
  // block. A backslash-ESCAPED backtick (odd backslash run) is literal text
  // and cannot OPEN a span (inside a span backslashes are literal, so the
  // closer needs no parity guard). Length-preserving mask to the U+0002 sentinel — code
  // spans RENDER as visible text, so the sentinel keeps them countable as
  // header-cell content while matching no link/table/word pattern.
  const fenceLineRe = /^ {0,3}(?:> {0,3}(?=>)|> ?)* {0,3}(?:`{3,}|~{3,})/;
  // A span also stops at an ATX HEADING line — a heading starts a new
  // block and can never lazily continue the previous paragraph.
  // Scanned on the ATTR-MASKED view (astro blankNonRenderedCode parity):
  // a backtick inside a quoted JSX attribute is inert text, and a backtick
  // inside MDX expression braces — anywhere in the expression, not only
  // the bare {`…`} shape — is a JS TEMPLATE delimiter whose VALUE renders
  // (species={[{name: `x`}]}), never a markdown code span (Codex #3646
  // r31/r33). The view is length-preserving, so masks land on the real
  // text at the view's offsets.
  const spanView = (() => {
    const v = maskJsxAttrQuotes(afterComments).split('');
    let d = 0;
    for (let k = 0; k < v.length; k += 1) {
      if (v[k] === '{') d += 1;
      else if (v[k] === '}') { if (d > 0) d -= 1; }
      else if (v[k] === '`' && d > 0) v[k] = ' ';
    }
    return v.join('');
  })();
  const spannedChars = afterComments.split('');
  spanView.replace(new RegExp(SPAN_RE_SOURCE, 'g'), (c, run, offset, whole) => {
    const lineStart = whole.lastIndexOf('\n', offset - 1) + 1;
    const lineEnd = whole.indexOf('\n', offset);
    const line = whole.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
    if (fenceLineRe.test(line)) {
      const open = line.replace(/^ {0,3}(?:> {0,3}(?=>)|> ?)*/, '').match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (!open || !(open[1][0] === '`' && open[2].includes('`'))) return c;
    }
    // A span cannot pair across a DEEPENING blockquote line or a LIST-ITEM
    // opener (both interrupt the paragraph) — leave the candidate unpaired;
    // its content stays visible for the link/table scanners.
    if (spanCrossesBlockBoundary(whole, offset, c)) return c;
    // UNESCAPED pipes survive the mask: GFM recognizes table rows at BLOCK
    // level, before inline code is parsed, so a pipe inside a code span is
    // still a live cell separator ("| `a | b` | c |" is a 3-cell header).
    // A pipe's preceding BACKSLASH RUN survives with it — "\\|" is escaped
    // cell CONTENT even inside code (splitCells applies the same parity),
    // so "| `a \\| b` | c |" stays a 2-cell header, not a 3-cell one.
    const masked = afterComments.slice(offset, offset + c.length).replace(/(\\*\|)|[^\n]/g, (ch, pipeRun) => pipeRun || '\u0002');
    for (let k = 0; k < masked.length; k += 1) spannedChars[offset + k] = masked[k];
    return c;
  });
  const spanned = spannedChars.join('');
  // Pass 3 — fenced code, per line, scoped to its blockquote AND list
  // containers. Opener VALIDITY is judged on the pre-span-mask source line:
  // a span mask can blank the info-string backtick that rejects a backtick
  // fence (or the prose before a mid-line run), and a masked residue must
  // not start reading as a fence.
  const sourceLines = afterComments.split('\n');
  let fence = null; // { ch, len, depth, listIndent }
  let fenceListIndent = 0; // content column of the current list item (0 = top level)
  let fenceListDepth = 0; // quote depth the current list lives at (0 = unquoted)
  let fencePrevBlank = true;
  // Line indices where THIS pass ends the list via fence geometry (a
  // dedented fence opener, or content dedented out of a fence's list item).
  // Pass 4 sees those fence lines BLANKED, so it cannot re-derive the list
  // end itself — the reset is propagated explicitly (Codex r33: a dedented
  // fence between "- item" and an indented code sample must not leave the
  // sample scanned as live list content).
  const listEndAt = new Set();
  const fenced = spanned.split('\n').map((l, i) => {
    // Blockquote-prefix matching is LIST-RELATIVE (same posture as pass 4):
    // inside a list item the first ">" may sit up to 3 past the item's
    // content column ("10. x" + "    > ```"). A fence opened at quote
    // depth > 0 scopes to its QUOTE container (depth check), so its
    // listIndent is 0.
    const quoteRe = fenceListIndent > 0 && fenceListDepth === 0
      ? new RegExp(`^ {0,${fenceListIndent + 3}}(?:> {0,3}(?=>)|> ?)+`)
      : /^ {0,3}(?:> {0,3}(?=>)|> ?)+/;
    const prefix = l.match(quoteRe);
    const depth = prefix ? (prefix[0].match(/>/g) || []).length : 0;
    const stripped = prefix ? l.slice(prefix[0].length) : l;
    const blank = stripped.trim() === '';
    const indent = stripped.match(/^ */)[0].length;
    // A DEDENTED blockquote interrupts an UNQUOTED list (no lazy
    // continuation); leaving the quote entirely ends a QUOTED list.
    const rawIndent = l.match(/^ */)[0].length;
    if (depth > 0 && !blank && fenceListIndent > 0 && fenceListDepth === 0 && rawIndent < fenceListIndent && !fence) fenceListIndent = 0;
    if (!blank && depth < fenceListDepth && !fence) { fenceListIndent = 0; fenceListDepth = 0; }
    // A fence opened inside a container ends with its container: a
    // non-blank line at a shallower quote depth — or dedented out of the
    // fence's list item (code has no lazy continuation) — is outside the
    // block and renders normally.
    if (fence && !blank && (depth < fence.depth || indent < fence.listIndent)) {
      // A fence's list end clears the tracked list only at the SAME quote
      // depth; only a top-level end propagates to pass 4's ambient state.
      if (indent < fence.listIndent) {
        if (fence.depth === fenceListDepth) { fenceListIndent = 0; fenceListDepth = 0; }
        if (fence.depth === 0) listEndAt.add(i);
      }
      fence = null;
    }
    if (fence) {
      // A closing fence may sit up to 3 past its list item's content column.
      const close = stripped.match(/^( *)(`{3,}|~{3,})\s*$/);
      if (close && close[1].length < fence.listIndent + 4 && close[2][0] === fence.ch && close[2].length >= fence.len) fence = null;
      return '';
    }
    // List tracking (pass-4 posture): a marker sets the item's content
    // column; a dedented non-blank line after a blank ends the list.
    // Quote-stripped indent is not comparable to the list content column,
    // so dedent-based list-END rules apply only to UNQUOTED lines.
    // NESTED list markers sit up to 3 past the parent's content column
    // ("- outer" + "    - inner") — the content column moves with them.
    // An interrupting block (ATX heading or thematic break) ends the list
    // even with no blank line — neither can lazily continue a list item.
    // A dashes-only break ("- - -") is a break, not a list marker.
    const fenceInterrupting = isInterruptingBlock(stripped);
    const listItem = fenceInterrupting ? null : stripped.match(/^( *)((?:[-*+]|\d+[.)])\s+)/);
    // The tracked list column applies only at ITS quote depth — a line at
    // a different depth measures against a fresh (zero) column.
    const listCol = depth === fenceListDepth ? fenceListIndent : 0;
    const markerAccepted = Boolean(listItem && listItem[1].length <= listCol + 3);
    if (markerAccepted) { fenceListIndent = listItem[1].length + listItem[2].length; fenceListDepth = depth; }
    else if (!blank && depth === fenceListDepth && indent < fenceListIndent
      && (fencePrevBlank || fenceInterrupting)) { fenceListIndent = 0; fenceListDepth = 0; }
    fencePrevBlank = blank;
    // Indented code is LIST-RELATIVE: inside a list item, code starts 4 past
    // the item's content column, so "10. item" + a 4-space fence is a fence
    // (relative indent 0), not indented code. Resolved in pass 4.
    if (/^\t/.test(stripped) || (!markerAccepted && indent >= (depth === fenceListDepth ? fenceListIndent : 0) + 4)) return l;
    // A fence may open DIRECTLY as list-item content ("- ~~~") — the
    // opener is matched on the post-marker text.
    const markerLen = markerAccepted ? listItem[1].length + listItem[2].length : 0;
    const openLine = markerLen ? stripped.slice(markerLen) : stripped;
    const open = openLine.match(/^ *(`{3,}|~{3,})(.*)$/);
    if (open) {
      const srcTail = sourceLines[i].slice((prefix ? prefix[0].length : 0) + markerLen);
      const srcOpen = srcTail.match(/^ *(`{3,}|~{3,})(.*)$/);
      if (srcOpen && !(srcOpen[1][0] === '`' && srcOpen[2].includes('`'))) {
        if (!markerAccepted && depth === fenceListDepth && indent < fenceListIndent) {
          fenceListIndent = 0; // a dedented fence ends the list
          if (depth === 0) listEndAt.add(i);
        }
        // A fence scopes to its QUOTE depth AND to the current list item's
        // QUOTE-RELATIVE content column — whether its own line carries the
        // marker ("> - ~~~") or it opens on a CONTINUATION line of a
        // quoted item ("> - item" then ">   ~~~"): quoted content
        // dedenting out of the item ends the fence (CommonMark).
        fence = { ch: open[1][0], len: open[1].length, depth, listIndent: depth === fenceListDepth ? fenceListIndent : markerLen };
        return '';
      }
    }
    return l;
  }).join('\n');
  // Pass 4 — blockquote prefixes, indented code (list-aware), per line.
  // Each line's QUOTE DEPTH is recorded alongside the stripped text: the
  // markers are removed here, but depth still separates blocks (a header
  // and delimiter at DIFFERENT depths are not one table).
  let listContext = false;
  let listContentIndent = 0;
  let prevBlank = true;
  const outDepths = [];
  // Per line: is it LIST content (a marker line, an item's continuation or
  // lazy continuation, blank lines inside the list)? Consumers that only
  // want TOP-LEVEL blocks (the body-image scanner) read this instead of
  // re-deriving list membership from raw indentation — a 1–3 space
  // indented top-level heading or paragraph is NOT nested (CommonMark).
  const outInList = [];
  const outText = fenced.split('\n').map((l, i) => {
    // A fence-geometry list end recorded by pass 3 (the fence lines it
    // judged are blanked here, so this pass cannot re-derive it).
    if (listEndAt.has(i)) listContext = false;
    // Nested markers may carry up to three spaces before the inner ">"
    // ("> " + "  > "); the LAST marker keeps only one optional space so
    // remaining indentation stays content. Blockquote stripping is
    // LIST-RELATIVE: inside a list item the first marker may sit up to
    // 3 past the item's content column ("10. x" + "    > quoted").
    const rawIndent = l.match(/^ */)[0].length;
    const quoteRe = listContext
      ? new RegExp(`^ {0,${listContentIndent + 3}}(?:> {0,3}(?=>)|> ?)+`)
      : /^ {0,3}(?:> {0,3}(?=>)|> ?)+/;
    const quotePrefix = l.match(quoteRe);
    outDepths.push(quotePrefix ? (quotePrefix[0].match(/>/g) || []).length : 0);
    const stripped = quotePrefix ? l.slice(quotePrefix[0].length) : l;
    const blank = stripped.trim() === '';
    const indented = /^(?: {4}|\t)/.test(stripped);
    // NESTED list markers sit up to 3 past the parent's content column —
    // the content column moves with them ("- outer" + "    - inner"). An
    // INTERRUPTING block (ATX heading, thematic break — dashes-only "- - -"
    // included — or a DEDENTED blockquote) ends the list even with no blank
    // line; none can lazily continue a list item.
    const interrupting = isInterruptingBlock(stripped)
      || Boolean(quotePrefix && listContext && rawIndent < listContentIndent);
    const listItem = interrupting ? null : stripped.match(/^( *)((?:[-*+]|\d+[.)])\s+)/);
    if (listItem && listItem[1].length <= (listContext ? listContentIndent + 3 : 3)) {
      listContext = true;
      listContentIndent = listItem[1].length + listItem[2].length;
    } else if (!blank && rawIndent < listContentIndent
      && ((!indented && prevBlank) || interrupting)) {
      listContext = false;
    }
    prevBlank = blank;
    outInList.push(listContext);
    if (indented) {
      if (!listContext) return '';
      const indent = stripped.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
      if (indent >= listContentIndent + 4) return '';
    }
    return stripped.replace(/^\s+/, '');
  }).join('\n');
  return { text: outText, depths: outDepths, inList: outInList };
}

function blankNonRenderedMarkdown(text) {
  return blankNonRenderedMarkdownWithDepths(text).text;
}

// GFM: a table is recognized only when header and delimiter rows have the
// same number of cells.
// Escaped pipes ("\\|") are cell CONTENT, not separators — but only under
// an ODD backslash run: "\\\\|" escapes the backslash, leaving a real
// separator.
function splitCells(line) {
  return line.trim().replace(/(\\+)\|/g, (m, bs) => (bs.length % 2 === 1 ? `${bs.slice(1)}\u0000` : m)).replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.replace(/\u0000/g, '\\|'));
}
function cellCount(line) {
  return splitCells(line).length;
}

// GFM delimiter row: EVERY cell is 1+ hyphens with optional edge colons
// (":-|-:" valid; ": | -" is not — a cell with no hyphen run breaks it).
function isDelimiterRow(line) {
  const cells = splitCells(line).map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

function extractRawMarkdownTables(text) {
  const { text: blanked, depths } = blankNonRenderedMarkdownWithDepths(text);
  const lines = blanked.split('\n');
  // Captured blocks use the RAW source lines (every pass preserves
  // newlines, so line indices align): the blanked form masks code-span
  // cell content to sentinels, which would make an edited cell compare
  // EQUAL to its legacy value in the refresh grandfather.
  const rawLines = String(text || '').split('\n');
  const tables = [];
  // Raw HTML tables are the other non-component table representation —
  // the passive-HTML allowlist admits <table>/<tr>/<td>, so catch them here
  // too (fence-blanked text, whitespace-normalized block).
  // Quoted (and static template-literal, MDX) ATTRIBUTE VALUES do not
  // render — `<span title="<table>…</table>">` is tooltip text, not a
  // table — so the HTML scan reads a length-preserving copy with those
  // values blanked (same masking the CTA link extractor applies). The
  // pipe-row scan below keeps the raw lines: GFM splits cells on raw
  // pipes BEFORE inline HTML is parsed, so a pipe inside an attribute
  // value really does split a cell.
  const attrMasked = blanked.replace(/<\/?[a-zA-Z][\w-]*(?:"[^"]*"|'[^']*'|\{`[^`]*`\}|[^>"'])*>/g, (tag) => tag.replace(/"[^"]*"|'[^']*'|\{`[^`]*`\}/g, (q) => {
    const edge = q[0] === '{' ? 2 : 1;
    return q.slice(0, edge) + q.slice(edge, -edge).replace(/[^\n]/g, ' ') + q.slice(-edge);
  }));
  const htmlTable = /<table\b[\s\S]*?<\/table\s*>/gi;
  let hm;
  // The captured block is the UNMASKED text (attribute values included)
  // so the refresh grandfather compares real content — a legacy table
  // whose colspan changed is a different table.
  while ((hm = htmlTable.exec(attrMasked)) !== null) tables.push(blanked.slice(hm.index, hm.index + hm[0].length).replace(/\s+/g, ' ').trim());
  for (let i = 1; i < lines.length; i += 1) {
    // Header = a pipe row; GFM allows EMPTY header cells ("| | |"), so no
    // visible-text requirement — the count match below is the signature.
    // A header that IS a list item's content ("- | A | B |") renders with
    // the marker removed, so the marker-stripped form is a candidate too.
    // A line that is already a BLOCK construct — an ATX heading ("# DIY |
    // Professional") — is not a paragraph the delimiter can transform:
    // GFM renders the heading, then the delimiter as ordinary text.
    const isAtxHeading = (h) => /^ {0,3}#{1,6}(?:[ \t]|$)/.test(h);
    const headerCandidates = [lines[i - 1]];
    const marked = lines[i - 1].match(/^(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (marked) headerCandidates.push(marked[1]);
    // The list-item form ("- # A | B") is a heading INSIDE the item — no
    // candidate on that line is a paragraph either.
    if (isAtxHeading(lines[i - 1]) || (marked && isAtxHeading(marked[1]))) continue;
    // GFM delimiter row: EVERY cell is 1+ hyphens with optional edge colons
    // (":-|-:" valid; ": | -" is not — a cell with no hyphen run breaks it).
    // Header and delimiter pair at the SAME quote depth — "> A | B" over
    // "> > - | -" is an outer-quote paragraph before a nested quote, not a
    // table — OR when the delimiter is an UNQUOTED lazy continuation of a
    // quoted header's paragraph ("> A | B" then "- | -"), which GFM still
    // reads as one table.
    // A delimiter-shaped SIBLING list item is not a table: when the header
    // line is itself a list item, a nested table's delimiter must be the
    // item's INDENTED content — a same-level marker on the delimiter line
    // ("- A | B" then "- | -") is the next bullet.
    const siblingItems = Boolean(marked) && /^(?:[-*+]|\d+[.)])\s+/.test(lines[i]);
    // A delimiter at a SHALLOWER depth (any number of dropped markers,
    // zero included) lazily continues the header's paragraph; a DEEPER one
    // starts a nested quote and never pairs.
    const delimiter = lines[i].includes('|') && isDelimiterRow(lines[i]) && !siblingItems
      && depths[i] <= depths[i - 1]
      && headerCandidates.some((h) => h.includes('|') && cellCount(lines[i]) === cellCount(h));
    if (!delimiter) continue;
    // Capture the whole block (header + delimiter + contiguous pipe rows),
    // whitespace-normalized, so refresh grandfathering can compare table
    // CONTENT rather than counts.
    let end = i + 1;
    while (end < lines.length && lines[end].includes('|') && lines[end].trim() !== ''
      && depths[end] <= depths[i - 1]) end += 1;
    tables.push(rawLines.slice(i - 1, end).join('\n').replace(/\s+/g, ' ').trim());
    i = end;
  }
  return tables;
}

// ---------------------------------------------------------------------------
// UNSUPPORTED BODY SYNTAX — fail-closed park (owner ruling 2026-08-28).
// The link/table/CTA scanners above are written for the PLAIN subset the
// writer emits: CommonMark paragraphs, headings, lists, simple blockquotes,
// inline links `[text](/path/)` on one line, and MDX components with
// literal props. Every other Markdown/HTML/MDX form — hand-written HTML
// anchors and tables, hidden or styled markup, reference-style links,
// wrapped link syntax, titles, autolinks, escapes, entities in
// destinations, CRLF endings, nested quotes, code spans in labels — is a
// syntax the writer never produces and a corner a static scanner can be
// tricked through. Rather than parse those precisely, a body that carries
// ANY of them PARKS for human review: the autonomous lanes lose nothing
// (writer output is plain) and the scanners only need to be right on the
// plain subset. Detection is deliberately over-broad — a false park costs
// one review, a missed form costs a published post without its CTA.
// Attribute detection is QUOTE-AWARE: the word "hidden" inside a
// component prop string ("…hidden ground nest…") is prose, not markup.
const UNSUPPORTED_BODY_SYNTAX = [
  ['cr_line_endings', /\r/],
  ['html_comment', /<!--/],
  // Tag-shaped rules capture the WHOLE element (open tag through its
  // close tag when present) so the refresh grandfather compares real
  // markup — a legacy anchor never licenses a differently-attributed one.
  ['raw_html_anchor', /<(a)(?=[\s/>]|$)(?:"[^"]*"|'[^']*'|[^>"'])*>?(?:[\s\S]*?<\/\1\s*>)?/im],
  ['raw_html_table', /<(table)(?=[\s/>]|$)(?:"[^"]*"|'[^']*'|[^>"'])*>?(?:[\s\S]*?<\/\1\s*>)?/im],
  ['unsupported_html_container', /<(template|script|style|noscript|datalist|dialog|details|pre|iframe|object|embed|form|input|button|textarea|select|svg|math)(?=[\s/>]|$)(?:"[^"]*"|'[^']*'|[^>"'])*>?(?:[\s\S]*?<\/\1\s*>)?/im],
  ['reference_link_definition', /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?\[(?:\\.|[^\]\\\n])*\]:/m],
  ['reference_link', /\]\s*\[/],
  ['wrapped_link_syntax', /\[[^\]]*\n[^\]]*\]\(|\]\([^)]*\n/],
  ['angle_bracket_destination', /\]\(\s*</],
  ['link_title', /\]\([^)\s]+\s+["'(]/],
  ['autolink', /<https?:\/\/[^>\s]+>/i],
  ['backslash_escape', /\\[\[\]()|!<>`]/],
  ['entity_or_encoded_destination', /\]\([^)]*(?:&|%|\.\.)/],
  ['jsx_href_expression', /href\s*=\s*\{/],
  ['template_literal_prop', /=\s*\{`/],
  ['nested_blockquote', /^ {0,3}>[ \t]*>/m],
  ['code_span_in_link_label', /\[[^\]]*`[^\]]*\]\(/],
  // Nested brackets inside a link label ("[See [Our [Termite] Service]](…)",
  // image-in-link) — never written by the writer; `{` excluded so
  // component JSON props ([{ "label": … }]) are not read as labels.
  ['nested_bracket_label', /\[[^\]\n{]*\[/],
];
// popover / inert subtrees are hidden (or non-interactive) until shown.
const VISIBILITY_ATTR_RE = /\s(?:hidden|aria-hidden|style|class|className|popover|inert)(?:\s*=|\s|\/?>|$)/i;
// Every unsupported CONSTRUCT in the body — { reason, text } per match —
// so refresh grandfathering can compare the actual markup, not just the
// category (a legacy `<a>` must not license a NEW, differently-hidden
// anchor). Matches use a global clone of each rule.
function unsupportedBodySyntaxConstructs(body) {
  // Exact licensed-photo attribution lines are catalog text (their Commons
  // URLs carry %28/%29), judged verbatim by the photo gate — Codex r7.
  const text = require('./licensed-photo-library').blankLibraryPhotoAttributions(String(body || ''));
  const out = [];
  for (const [name, re] of UNSUPPORTED_BODY_SYNTAX) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let mm;
    while ((mm = g.exec(text)) !== null) {
      out.push({ reason: name, text: mm[0] });
      if (mm[0].length === 0) g.lastIndex += 1;
    }
  }
  // Raw (lowercase) HTML tags: ANY brace is an MDX expression — a spread
  // ("{...{hidden: true}}"), a computed prop, a template — which a static
  // scan cannot evaluate; and a visibility-affecting attribute (quoted /
  // template-literal VALUES blanked first so their text never reads as an
  // attribute name). MDX components (uppercase) are the writer contract
  // and are validated by their own gates.
  const tagScan = /<\/?[a-z][\w-]*(?:"[^"]*"|'[^']*'|\{`[^`]*`\}|\{[^}]*\}|[^>"'{])*>/g;
  let tm;
  while ((tm = tagScan.exec(text)) !== null) {
    if (tm[0].includes('{')) out.push({ reason: 'jsx_expression_attribute', text: tm[0] });
    const bare = tm[0].replace(/"[^"]*"|'[^']*'|\{`[^`]*`\}|\{[^}]*\}/g, '""');
    if (VISIBILITY_ATTR_RE.test(bare)) out.push({ reason: 'hidden_or_styled_markup', text: tm[0] });
  }
  return out;
}
function unsupportedBodySyntax(body) {
  return [...new Set(unsupportedBodySyntaxConstructs(body).map((c) => c.reason))];
}
// Refresh grandfather: constructs the live prior body already carried
// (exact text, whitespace-normalized, as a MULTISET) pass; every other
// construct — a new one, or a changed one — is reported by reason. Both
// the manual-lane finding and the quality gate's hard check use this so
// they can never disagree.
function unsupportedBodySyntaxAdded(body, priorBody) {
  const key = (c) => `${c.reason}\u0000${c.text.replace(/\s+/g, ' ').trim()}`;
  const prior = new Map();
  for (const c of unsupportedBodySyntaxConstructs(priorBody)) { const k = key(c); prior.set(k, (prior.get(k) || 0) + 1); }
  const added = [];
  for (const c of unsupportedBodySyntaxConstructs(body)) {
    const k = key(c);
    const n = prior.get(k) || 0;
    if (n > 0) { prior.set(k, n - 1); continue; }
    if (!added.includes(c.reason)) added.push(c.reason);
  }
  return added;
}

function hasRawMarkdownTable(text) {
  return extractRawMarkdownTables(text).length > 0;
}

// True when `body` contains a raw table that the prior body did NOT carry —
// content-compared (normalized block multiset), so a refresh that deletes a
// legacy table and adds a DIFFERENT one is still a violation even at equal
// counts; only genuinely preserved legacy tables are grandfathered.
function hasUnpreservedRawTable(body, priorBody) {
  const current = extractRawMarkdownTables(body);
  if (current.length === 0) return false;
  const prior = new Map();
  for (const t of extractRawMarkdownTables(priorBody)) prior.set(t, (prior.get(t) || 0) + 1);
  for (const t of current) {
    const n = prior.get(t) || 0;
    if (n === 0) return true;
    prior.set(t, n - 1);
  }
  return false;
}

// Blog bodies only (service/city page bodies are component-driven and the
// autonomous lanes get the same rule from the quality gate's common hard
// check). Refresh drafts GRANDFATHER only tables the live prior body
// already carried — content-compared, same posture as the component/route
// grandfathers: preserving a legacy table must not park the lane forever,
// but the writer ADDING or SWAPPING IN a table is still a finding.
function rawMarkdownTableFinding(body, { targetIsBlog = false, isRefresh = false, priorBody = null } = {}) {
  if (!targetIsBlog) return null;
  const violated = isRefresh ? hasUnpreservedRawTable(body, priorBody) : hasRawMarkdownTable(body);
  if (!violated) return null;
  return finding('P1', 'RAW_MARKDOWN_TABLE', 'Body contains a raw markdown pipe table — tabular data must render via <ComparisonTable> (owner rule 2026-08-27).');
}

// Fail-closed park on the MANUAL lanes too (publishAstro / calendar run
// only this evaluator): a blog body outside the writer's plain subset is a
// P1. Refresh drafts grandfather by FEATURE NAME — a form the live prior
// body already carried (a legacy hand-written <a href="tel:">) does not
// make the post unpublishable, but any NEWLY introduced form still parks.
function unsupportedBodySyntaxFinding(body, { targetIsBlog = false, isRefresh = false, priorBody = null } = {}) {
  if (!targetIsBlog) return null;
  const added = isRefresh ? unsupportedBodySyntaxAdded(body, priorBody) : unsupportedBodySyntax(body);
  if (!added.length) return null;
  return finding('P1', 'UNSUPPORTED_BODY_SYNTAX', `Body uses Markdown/HTML syntax outside the supported writer subset (${added.join(', ')}) — parked for review (owner ruling 2026-08-28).`);
}

// CTA-wording hard rule (owner 2026-08-27) — enforced HERE so every blog
// publish lane (manual /blog/:id/publish-astro, legacy BlogWriter,
// refresh) carries it, via seo-completion-gate's shared collector (lazy
// require: that module requires this one at load). The brief-independent
// half (inspection-request anchors, wording-free actionable conversion
// anchors) always runs; passing the post's `service` also runs the
// SERVICE-TYING half (estimate/quote anchors must name the post's own
// service), so a wrong-service CTA parks on the lanes the completion gate
// never sees. Refresh drafts GRANDFATHER anchors the live prior body
// already carried — content-compared, same posture as the raw-table
// grandfather.
function forbiddenCtaWordingFinding(body, { targetIsBlog = false, isRefresh = false, priorBody = null, service = null } = {}) {
  if (!targetIsBlog) return null;
  try {
    const { collectForbiddenCtaAnchors } = require('./seo-completion-gate');
    // A LOADED module without the export is a test double that deliberately
    // neutralizes the gate — skip. A require/evaluation FAILURE falls to the
    // catch below and routes to review (fail closed).
    if (typeof collectForbiddenCtaAnchors !== 'function') return null;
    const current = collectForbiddenCtaAnchors(String(body || ''), { service });
    if (current.length === 0) return null;
    const prior = new Map();
    if (isRefresh) {
      for (const a of collectForbiddenCtaAnchors(String(priorBody || ''), { service })) prior.set(a, (prior.get(a) || 0) + 1);
    }
    for (const a of current) {
      const n = prior.get(a) || 0;
      if (n === 0) return finding('P1', 'FORBIDDEN_CTA_WORDING', `CTA link anchor "${a}" violates the CTA-wording rule — conversion anchors use estimate/quote wording tied to the post's service, and inspection-request anchors are forbidden (owner rule 2026-08-27).`);
      prior.set(a, n - 1);
    }
    return null;
  } catch (err) {
    return finding('P1', 'FORBIDDEN_CTA_WORDING', `CTA-wording check could not evaluate (${err.message}) — routed to review (fail closed).`);
  }
}

// Disclaimer exemptions come in two scopes. FOOTPRINT-scoped phrases name
// the service area itself and safely exempt a whole clause ("Naples is
// outside our service area"). Bare negated verbs ("don't include") are NOT
// clause-level exemptions — "plans that don't include termite coverage"
// negates a service line, not the footprint — so negation exempts a city
// only when the city itself is the OBJECT of the negated verb (see
// cityNegationRe). Tested on apostrophe-normalized text.
const FOOTPRINT_DISCLAIMER_RE = /\b(outside (?:of )?(?:our|the) (?:(?:service|coverage) )?(?:areas?|footprints?)|(?:not|isn'?t|aren'?t) (?:currently )?(?:in|within|inside|(?:a )?part of|included in|covered by) our (?:(?:service|coverage) )?(?:areas?|footprints?)|(?:not|isn'?t|aren'?t) (?:currently )?(?:a (?:waves(?: pest control)?(?:'s|')? )?(?:service|coverage) area|one of (?:our|waves(?:'s|')?) (?:service|coverage) areas)\b|beyond our (?:(?:service|coverage) )?(?:areas?|footprints?)|our (?:(?:service|coverage) )?(?:areas?|footprints?) (?:excludes?|does not (?:include|extend|reach)|doesn'?t (?:include|extend|reach))\b)\b/i;

// "…does not include Tampa", "we no longer serve Naples" — the negated
// verb's object (within a few words) is this specific city.
// The gap after the negated verb tolerates list separators so every city in
// "we don't serve Naples, Tampa, or Miami" is exempt, not just the first.
// "excludes Naples" and "stops short of Naples" deny service in POSITIVE
// verb form — same honest boundary copy as the do-not forms.
// The gap after the negated verb tolerates comma-separated city lists
// ("we don't serve Naples, Tampa, or Miami") but must NOT cross into a new
// affirmative clause — "We do not serve Naples, we serve Tampa" restates
// service, so the gap refuses a comma followed by a claim subject and
// refuses dashes entirely (a dash splice is a new clause, not a list).
// Replace disclaimer spans with spaces so claim-context tests on a prefix
// never match the disclaimer's own wording (offsets are preserved).
function blankDisclaimers(text, ranges) {
  let out = text;
  for (const [s, e] of ranges) out = out.slice(0, s) + ' '.repeat(e - s) + out.slice(e);
  return out;
}

function cityNegationRe(citySource) {
  return new RegExp(
    `(?:(?:do not|don'?t|does not|doesn'?t|no longer|won'?t|will not|cannot|can'?t|is not|isn'?t|are not|aren'?t|was not|wasn'?t|were not|weren'?t) (?:currently |yet |now |just )?(?:includ(?:e|ing)|cover(?:ing)?|serv(?:e|ing)|servic(?:e|ing)|extend(?:ing)?(?: to| into)?|reach(?:ing)?|treat(?:ing)?|visit(?:ing)?|book(?:ing)?|schedul(?:e|ing)|offer(?:ing)?|provid(?:e|ing)|deliver(?:ing)?)|excludes?|stops? (?:short of|before|at)|(?:is|are|was|were)?\\s*(?:not|never|no longer)\\s+(?:currently\\s+)?(?:available|offered|provided)\\s+(?:in|to|for|near|throughout|across)|unavailable\\s+(?:in|to|for|near|throughout|across)|,\\s*(?:but\\s+)?(?:not|excluding|except)\\b[^.!?;]{0,25}?(?=[^.!?;]{0,5}${citySource})|no (?:need|reason) (?:for\\b(?!(?:\\s+[\\w.-]+){0,4}\\s+to\\s+(?:wait|delay|hesitate|skip|miss|forgo|forego|go without|risk)\\b)|to (?!(?:wait|delay|hesitate|put off|hold off|postpone|rush|skip|miss|forgo|forego|go without|risk|call around|shop around|hunt)\\b)\\w+)(?![^.!?]{0,60}[;,—–-]\\s*(?:just\\s+)?(?:book|schedule|call|order|text)\\b))(?:(?!,\\s*(?:we|our|waves|waveguard|you)\\b|\\s(?:and|but)\\s+(?:you\\s+)?(?:also\\s+)?(?:can\\s+|could\\s+|will\\s+|would\\s+|may\\s+|might\\s+|do\\s+|does\\s+|now\\s+|still\\s+|also\\s+|\\w+ly\\s+){0,2}(?:offer|provid|deliver|serv|treat|cover|exterminat|remov|eliminat|manag|work|operat|book|schedul|visit|spray|inspect|handl|protect|includ|extend|reach|help)|\\s(?:and|but|yet)\\s+(?:is|are|was|were)\\b|\\bto\\s+(?:book|schedul|call|order|get|claim|redeem|start|begin|launch)\\w*\\b|,\\s*(?:book|schedul|call|order|get)\\w*\\b|[:(]\\s*(?:just\\s+)?(?:book|schedul|call|order|text|start)\\w*\\b|[\\s(]but\\s+(?:call|text|contact)\\s+(?:us|waves)\\b|,\\s*(?:now\\s+|currently\\s+|also\\s+|still\\s+)?(?:serving|offering|covering|treating)\\b|,\\s*(?=[^.!?]{0,40}\\b(?:is|are)\\s+(?:now\\s+|currently\\s+)?(?:in|part of|one of|available)\\b)|\\b(?:before|when|while|after|if|whenever)\\s+(?:book|schedul|call|order)\\w*\\b|\\sand\\s+[^.!?;]{0,30}?\\b(?:is|are)\\s+(?:now\\s+)?(?:available|offered|provided)\\b|\\sand\\s+(?=[^.!?]{0,30}\\b(?:is|are)\\s+(?:now\\s+|currently\\s+)?(?:in|part of|one of)\\b)|\\b(?:we|our|waves|waveguard)\\s+(?:\\w+\\s+){0,2}?(?:provid|offer|deliver|serv|treat|cover|exterminat|remov|eliminat|manag|work|operat|book|schedul|visit|spray|inspect|handl|protect|get)\\w*\\b)[^.!?;–—]){0,60}?\\b${citySource}|${citySource}\\b[^.!?;|]{0,10}\\|?\\s*not\\s+(?:currently\\s+)?(?:available|offered|served)\\b(?![^|]{0,60}\\b(?:schedul|book)\\w*\\s+(?:(?:your|a|an)\\s+)?(?:pest|mosquito|termite|lawn|service|treatment|visit|appointment|online|now|today)\\b)(?![^|]{0,60}\\b(?:call|text|contact)\\s+(?:waves|us)\\b)|(?<!\\b(?:serv(?:e|es|ing|ice|ices|icing)|treat(?:s|ing)?|cover(?:s|ing)?|visit(?:s|ing)?|spray(?:s|ing)?|inspect(?:s|ing)?|protect(?:s|ing)?|handl(?:e|es|ing)|exterminat\\w+|in|throughout|across)\\s+)${citySource}(?:(?!\\b(?:we|our|waves|waveguard)\\b\\s+(?:\\w+\\s+){0,2}?(?:serv|treat|cover|visit|spray|inspect|protect|handl|exterminat|book|schedul|offer|provid|deliver|get)\\w*)[^.!?]){0,40}\\b(?:is|sits|falls|lies) (?:just )?(?:outside|beyond|out of|past|(?:south|north|east|west) of\\b(?=[^.!?]{0,30}\\b(?:our|the)\\s+(?:service\\s+)?(?:area|footprint)\\b))\\b`,
    'i',
  );
}

// Markdown-aware segmentation: blank lines split blocks; marker lines
// (headings, list items, quotes, tables, JSX) are their own segments; and
// consecutive PROSE lines re-join with a space — a soft-wrapped paragraph
// renders as one sentence and must be scanned as one.
// SELF-CLOSING marker lines (headings, JSX tags) are their own segments;
// CONTINUABLE markers (list items, quotes, tables) start a segment that
// absorbs following soft-wrapped lines — markdown renders a wrapped list
// item as one item, and consecutive `>` lines as one quoted paragraph.
const MARKDOWN_SELF_CLOSING_LINE_RE = /^\s*(?:#{1,6}\s|<\/?[A-Za-z])/;
const MARKDOWN_CONTINUABLE_MARKER_RE = /^\s*(?:[-*+]\s|\d+[.)]\s|>\s?|\|)/;

function markdownSegments(body) {
  const segments = [];
  for (const block of String(body || '').split(/\n{2,}/)) {
    let current = '';
    const lines = block.split('\n');
    let inTable = false;
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      const pipeCount = (line.match(/\|/g) || []).length;
      const tableish = (inTable && pipeCount >= 1) || /^\s*\|/.test(line) || pipeCount >= 2
        || (pipeCount === 1 && (/^[\s:|-]+$/.test(line) && line.includes('-')
          || /^[\s:|-]+$/.test(lines[li + 1] || '') && (lines[li + 1] || '').includes('-')
          || /^[\s:|-]+$/.test(lines[li - 1] || '') && (lines[li - 1] || '').includes('-')));
      inTable = tableish;
      if (MARKDOWN_SELF_CLOSING_LINE_RE.test(line) || tableish) {
        if (current) { segments.push(current); current = ''; }
        segments.push(line);
      } else if (MARKDOWN_CONTINUABLE_MARKER_RE.test(line)) {
        if (/^\s*>/.test(line) && /^\s*>/.test(current)) {
          current = `${current} ${line.replace(/^\s*>\s?/, '').trim()}`;
        } else {
          if (current) segments.push(current);
          current = line;
        }
      } else {
        current = current ? `${current} ${line.trim()}` : line;
      }
    }
    if (current) segments.push(current);
  }
  return segments;
}

// Sentence split preserves dotted place abbreviations (St. Petersburg); a
// rare genuine "St."-final sentence merges with the next, which only widens
// the claim scope — fails closed. Clause split mirrors the astro-side gate.
const FOOTPRINT_SENTENCE_SPLIT_RE = /(?<=[.!?])(?<!\bSt\.)(?<!\bFt\.)(?<!\bMt\.)(?<!\b[eE]\.[gG]\.)(?<!\b[iI]\.[eE]\.)(?<!\bvs\.)\s+/;
// Bare adversatives and "and we/our …" split too — the joints where a
// disclaimer half hides an affirmative half. "and" splits ONLY before a
// new we/our subject: a bare ", and" boundary would sever the tail of an
// Oxford-comma object list ("We serve Sarasota, Venice, and Naples").
// "while" splits ONLY before a third-party subject (adversative "…while
// Tampa faces different rules"); temporal "while we treat the lawn" keeps
// the city and the service verb in one clause — splitting there severed
// the exact context the gate evaluates.
// "whether" opens a subordinate question clause — "our customers ask
// whether Naples termites behave differently" carries the demand signal in
// one clause and a factual comparison in the other; splitting keeps the
// blocked city bound to its own (claim-free) clause.
// "whether" splits ONLY after a question/reporting verb ("ask whether…") —
// a trailing scope clause ("we treat your home whether you live in Naples")
// keeps the city bound to its claim verb.
const FOOTPRINT_CLAUSE_SPLIT_RE = /;(?!\s*(?:just\s+)?(?:book|schedul|call|order|text)\w*\b)(?!\s*(?:[Ww]aves\s+(?:does|do)\s+(?:too|the same)|so does [Ww]aves|as does [Ww]aves|including [Ww]aves)\b)\s*|\s*[–—]\s*(?=(?:we|our|waves|waveguard)\b|[^.!?]{0,80}\b(?:is|are|was|were|has|have|lies?|sits?|falls?|remains?)\b)|,\s*(?:but(?!\s+also\b(?!\s+(?:we|our|waves|waveguard)\b))(?!\s+(?:we|waves\w*|our\s+\w+)\b[^.!?]{0,40}\b(?:(?:by|on|upon)\s+request|(?:if|when|as|where)\s+needed|as\s+necessary|on\s+demand)\b)(?!\s+(?:just\s+)?(?:book|schedul|call|order|text|contact)\w*\b)|yet|however|though|although|whereas|so(?=\s+(?:we|our|waves|waveguard)\b)|while(?!\s+(?:we|our|waves|waveguard)\b))\s+|\s+(?:but(?!\s+also\b(?!\s+(?:we|our|waves|waveguard)\b))(?!\s+(?:we|waves\w*|our\s+\w+)\b[^.!?]{0,40}\b(?:(?:by|on|upon)\s+request|(?:if|when|as|where)\s+needed|as\s+necessary|on\s+demand)\b)(?!\s+(?:just\s+)?(?:book|schedul|call|order|text|contact)\w*\b)|however|yet|though|although|whereas|while(?!\s+(?:we|our|waves|waveguard)\b)|whether(?<=\b(?:ask|asks|asked|asking|wonder|wonders|wondered|wondering|question|questions|questioned|questioning|debate|debates|debated|debating|unsure|know|knows|knew|check|checks|checked|checking|confirm|confirms|confirmed|confirming|decide|decides|decided|deciding|sure)\s+whether))\s+|(?<!\b(?:is|are|was|were))(?<!,)\s+(?:how|when|where|why)\s+(?=(?:we|our|waves|waveguard)\b)|(?<=^\s*(?:because|since|due to|given that)\b[^,;]{1,80}),\s*(?=(?:we|our|waves|waveguard)\b)|,?\s+and\s+(?=(?:we|our|waves|waveguard)\b)/i;

// "We serve Sarasota; Venice; and Naples." renders as ONE claim list — a
// semicolon before a capitalized continuation (optionally "and"/"or") is a
// list separator, not a clause boundary, so the claim verb must carry across
// it. A semicolon before a new claim subject ("…; We also serve Tampa") or
// lowercase prose still splits. Case-sensitive on purpose: the capital is
// the list-item signal.
// A semicolon whose following fragment is NOTHING BUT list glue (optionally
// "and"/"or" plus capitalized place words and separators) is a list
// separator (a short trailing qualifier like "year-round" is tolerated); a
// fragment with real lowercase prose is a clause and stays split — "We serve Sarasota; Tampa mosquito season starts earlier" must
// NOT glue Tampa onto the claim.
const LIST_FRAGMENT_RE = /^\s*(?!(?:We|Our|Waves|WaveGuard)\b)(?:(?:and|or|nor)\s+|[&/+]\s*|(?!(?:We|Our|Waves|WaveGuard)\b)[A-Z][A-Za-z'’.&-]*[\s,–—-]*(?:(?:[a-z-]+\s+){0,2}?(?:homeowners?|homes?|property owners?|properties|lawns?|yards?|businesses?|neighborhoods?|residents?|customers?|families|areas?|communit(?:y|ies)|markets?|suburbs?|districts?|corridors?|condos?|condominiums?|apartments?|restaurants?|hotels?|offices?|schools?|storefronts?|warehouses?|facilities|clinics?|shops?|stores?|marinas?|resorts?)[\s,]*)*)+(?:(?:year[- ]round|weekly|monthly|quarterly|seasonally|daily|annually|too|as well|and more|included?|covered|every(?:\s+\w+){1,2}|each(?:\s+\w+){1,2}|during(?:\s+\w+){1,2}|in(?:\s+\w+){1,2}|from(?:\s+\w+){1,3}|for(?:\s+\w+){1,3})[\s,]*){0,2}\.?\s*$/;

function rejoinListSemicolons(sentence) {
  const out = [];
  for (const part of String(sentence || '').split(/;(?!\s*(?:just\s+)?(?:book|schedul|call|order|text)\w*\b)(?!\s*(?:[Ww]aves\s+(?:does|do)\s+(?:too|the same)|so does [Ww]aves|as does [Ww]aves|including [Ww]aves)\b)\s*/)) {
    if (out.length && LIST_FRAGMENT_RE.test(part)) out[out.length - 1] += `, ${part}`;
    else out.push(part);
  }
  return out;
}

// Glue allowed between a footprint disclaimer and a city it exempts when the
// disclaimer comes FIRST ("Outside our service area: Naples, Fort Myers, and
// Cape Coral."): separators, list connectors, and capitalized place words
// only. Any lowercase verb ("…: Naples, our techs treat Tampa") breaks the
// glue and the trailing city flags. Case-sensitive on purpose.
const DISCLAIMER_LIST_GLUE_RE = /^[\s:;,–—-]*(?:(?:and|or|nor|plus|including|include\b|such as|as well as|as well|too|of|the|is|are|count(?:y|ies)|for now|for the moment|today|currently|at this time|right now|yet|so far|at present)[\s,;:]*|[A-Z][A-Za-z'.&-]*[\s,;:–—-]*)*\.?\s*$/;

// City list BEFORE the disclaimer: "Naples, Fort Myers, Cape Coral, Bonita
// Springs, Estero, and Marco Island are outside our service area." — the
// first city sits far past any fixed window, so the pre-disclaimer
// exemption also accepts an arbitrarily long run of pure list glue plus the
// linking verb between the city and the disclaimer phrase.
const PRE_DISCLAIMER_GLUE_RE = /^[\s,;:]*(?:(?:and|or|nor|all|both|are|is|sit|sits|fall|falls|lie|lies|remain|remains|of|the)\s+|[A-Z][A-Za-z'.&-]*[\s,;:]*)*$/;

// A markdown list item ("- Naples", "2) Venice") — used to re-attach a
// colon-terminated claim intro ("We serve these cities:") to each item.
const LIST_ITEM_MARKER_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;

// Metro names inside pest / plant / material compounds are not places —
// stripped before the prose footprint scan AND the topic-targeting gate's
// out-of-area matchers (the gate imports this so both scans agree).
// Turf-cultivar shorthand in LAWN context ("doveweed in st augustine", "…lawn is Bermuda") is the grass, not the city / country; a following service or geo word keeps the geographic reading ("pest control in St. Augustine", "Bermuda pest control").
const GEO_COMPOUND_EXEMPT_RE = /\b(?:riverview\s+(?:blvd\.?|boulevard|dr\.?|drive|high\s+school)|san\s+jose\s+scales?|portland\s+cement|columbus\s+grass|boston\s+(?:fern|ivy|terrier)s?|baltimore\s+orioles?|nashville\s+warblers?|savannah\s+sparrows?|houston\s+toads?|denver\s+boots?|memphis\s+style|chicago\s+style|new\s+york\s+style|philadelphia\s+cream\s+cheese|buffalo\s+grass|kentucky\s+bluegrass|bermuda\s*grass|st\.?\s*augustine\s*(?:grass|lawns?|sod|turf)|phoenix\s+palms?|jupiter\s+plants?|(?:navel|sour|sweet|blood|mandarin|valencia|wild|bitter)\s+oranges?|oranges?\s+(?:(?:pests?|bugs?|insects?)\b(?!\s+(?:control|removal|exterminat\w*|treatments?|services?|compan\w+)\b)|trees?|groves?|oil|peels?|juice|blossoms?|rust\s+mites?)|(?:doveweed|torpedo\s*grass|dollarweed|crabgrass|nutsedge|sedges?|weeds?|grubs?|chinch\s+bugs?|sod\s+webworms?|armyworms?|mole\s+crickets?|brown\s+patch|large\s+patch|gray\s+leaf\s+spot|dollar\s+spot|take-?all\s+root\s+rot|fungus|thatch|fertiliz\w+|mowing|watering|overseeding|weed\s+control|lawns?|turf|sod)\s+(?:in|on|for|into)\s+(?:st\.?\s*augustine|bermuda|zoysia|bahia|centipede)(?:\s*grass)?\b(?!\s+(?:pest|termite|exterminat\w*|rodent|mosquito|county|fl\b|florida|island|beach|homes?|homeowners|households|houses|residents|neighborhoods|neighbourhoods|communities|properties|families|businesses|customers|hoas?|condos?|apartments|area))|\b(?:is|are|was|were|vs\.?|versus|or|and|than|to)\s+(?:bermuda|zoysia|bahia|centipede|st\.?\s*augustine)(?:\s*grass)?\b(?!\s+(?:pest|termite|exterminat\w*|rodent|mosquito|county|fl\b|florida|island|beach|triangle|homes?|homeowners|households|houses|residents|neighborhoods|neighbourhoods|communities|properties|families|businesses|customers|hoas?|condos?|apartments|area)))\b/gi;

function offFootprintCityFinding(text) {
  // Link DESTINATIONS are invisible to readers — a blocked city inside a
  // URL is not a rendered claim. Blank them (keeping anchor text) first.
  const s = String(text || '')
    // MDX/HTML comments never render — commented-out copy is not a claim.
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // Wrapper chars trailing sentence punctuation ("?*" / ".**") hide the
    // sentence end from the splitter — drop them; rendering is unchanged.
    .replace(/([.!?])[*_`]+(\s|$)/g, '$1$2')
    // Same-line HTML FAQ pairs ("…?</h3><p>Yes.") — closing block tags
    // end their segment so question and answer split.
    .replace(/<\/(?:h\d|p|li|blockquote|td|th|tr|div)>/gi, '$&\n')
    // A quoted phrase attributed to a third party (or discussed AS a
    // phrase) is not Waves' own claim — blank the quote content.
    .replace(/((?:(?:(?<!\bas\s)a|(?<!\bas\s)an|another|one|some|that|this|(?<!\bwaves\s+is\s)(?<!\bwe\s+are\s)the)\s+(?:competitor|compan(?:y|ies)|provider|firm)s?|competitors\b|providers\b|(?<!\bour )(?<!\bwe )(?:phrase|wording|term|example)s?)\b[^.!?"\u201c]{0,25}["\u201c])([^"\u201d]{0,120})(["\u201d])(?![^.!?]{0,40}\b(?:and so do we|so do we|we do too|as do we|including us|including waves|same here|so does waves|as does waves|waves (?:does|do) (?:too|the same))\b)/gi, '$1…$3')
    .replace(/\s(?:href|src)\s*=\s*\"[^\"]*\"/gi, ' ')
    .replace(/\s(?:href|src)\s*=\s*'[^']*'/gi, ' ')
    .replace(/\]\(\s*[^)]*\)/g, '](#)')
    .replace(/https?:\/\/[^\s)\]>"'`]+/gi, '')
    .replace(GEO_COMPOUND_EXEMPT_RE, ' ');
  if (!s) return null;
  const cities = outOfAreaCities();
  const cityRes = cities.map((city) => {
    // "St." may be written without the period; multi-word cities may wrap;
    // St. Petersburg matches its local "St. Pete" abbreviation. No "Bay"
    // exemption — "we service Tampa Bay" targets an out-of-footprint region
    // and must flag; factual water-body mentions pass because they carry no
    // claim context (the claim gate does that discrimination).
    // "<Name> County" entries also match the plural-list shorthand "Lee and
    // Collier counties": the bare name counts when a "counties" head
    // follows the (possibly multi-name) list it sits in.
    const countyBase = city.match(/^(.+) County$/);
    const source = city === 'St. Petersburg'
      ? '(?:St\\.?|Saint)\\s+Pete(?:rsburg)?'
      : countyBase
        ? `${escapeRegExp(countyBase[1]).replace(/\\\./g, '\\.?')}(?:\\s+Count(?:y|ies)\\b|(?=(?:(?:\\s*(?:,|and|&|or))+\\s*[A-Z][\\w.-]+)*\\s+count(?:y|ies)\\b))`
        : escapeRegExp(city).replace(/\\\./g, '\\.?').replace(/^Fort/, '(?:Fort|Ft\\.?)').replace(/\s+/g, '\\s+');
    return { city, re: new RegExp(`\\b${source}\\b`, 'gi'), negationRe: cityNegationRe(source) };
  });
  // Markdown segmentation first — blocks/marker lines split, soft-wrapped
  // prose re-joins so a hard-wrapped paragraph is scanned as the one
  // sentence it renders as (the joined meta lines stay separate segments).
  // "We serve these cities:" followed by "- Naples" bullets is ONE rendered
  // claim — the intro carries the service verb, each item carries a city, and
  // neither alone would flag. Re-attach a colon-terminated intro to every
  // following list item; the intro persists across the whole list (blank
  // lines included) and clears at the next non-list prose segment.
  const scanUnits = [];
  let listIntro = '';
  // A table header row carries claim context for every row beneath it
  // ("| Areas we serve |" / "| Naples |") — attach the header to each data
  // row so the claim text and the city are scanned together.
  let tableIntro = '';
  let lastTableRow = '';
  const consumedRows = new Set();
  const allSegments = markdownSegments(s);
  for (let segIndex = 0; segIndex < allSegments.length; segIndex += 1) {
    if (consumedRows.has(segIndex)) continue;
    const segment = allSegments[segIndex];
    const trimmed = segment.trim();
    const nextTrimmed = (allSegments[segIndex + 1] || '').trim();
    const sepLike = (t) => /^[\s:|-]+$/.test(t) && t.includes('-');
    if (/^\|.+/.test(trimmed) || (trimmed.includes('|') && (sepLike(nextTrimmed) || sepLike(trimmed) || (tableIntro && (/^\|/.test(trimmed) || (trimmed.match(/\|/g) || []).length >= 2 || (!/[.!?]/.test(trimmed) || trimmed.length < 140)))))) {
      listIntro = '';
      // A row directly above a separator row is the NEXT table's header —
      // never carry a previous table's claim context onto it.
      if (sepLike(nextTrimmed)) {
        tableIntro = '';
        // Multi-question headers pair with their answer row CELL BY CELL —
        // "| Do you serve Naples? | Do you serve Tampa? |" over
        // "| No | Yes |" denies Naples and affirms Tampa.
        {
          const answerRow = (allSegments[segIndex + 2] || '').trim();
          const strip = (row) => { const cs = row.split('|').map((c) => c.trim()); if (cs.length && cs[0] === '') cs.shift(); if (cs.length && cs[cs.length - 1] === '') cs.pop(); return cs; };
          const qCells = strip(trimmed);
          const aCells = strip(answerRow);
          if (/\?/.test(trimmed) && qCells.length > 1 && qCells.length === aCells.length
            && qCells.some((c) => /\?/.test(c))) {
            for (let ci = 0; ci < qCells.length; ci += 1) {
              if (/\b(?:local|another|different)\b[^|?]{0,30}\b(?:provider|compan\w*|firm|exterminator)/i.test(qCells[ci] || '')) continue;
              if (/no,?\s+but\b[^|]{0,40}\b(?:(?:by|on|upon)\s+request|(?:if|when|as|where)\s+needed|as\s+necessary|on\s+demand)\b/i.test(aCells[ci] || '')) {
                scanUnits.push(`${qCells[ci].replace(/\b(?:do|does|can|could|will|would|is|are)\s+(?:you|your\s+\w+|waves\w*)\s+/i, 'our team ').replace(/\?/g, '')} ${aCells[ci]}`);
                continue;
              }
              if (/^(?:\*\*)?(?:yes|sure|definitely|certainly|yeah|indeed|you bet)\b(?!\s*,?\s*(?:but\s+)?not\b)(?![^.!?]{0,40}\b(?:local|another|different)\s+(?:provider|compan\w*|firm|exterminator)\w*\b)(?![^.!?]{0,40}\b(?:but\s+not\s+(?:from|by|through|with|us|waves)|not\s+from\s+(?:waves|us)|(?:choose|contact|call|try)\s+a\s+local)\b)/i.test(aCells[ci])) {
                scanUnits.push(`${answerRow} ` + qCells[ci]
                  .replace(/\b(?:do|does|can|could|will|would)\s+(?:you|your\s+\w+|waves\w*)\s+(?:have|carry)\s+/i, 'we offer ')
                  .replace(/\b(?:do|does|can|could|will|would|is|are)\s+(?:you|your\s+\w+|waves\w*)\s+/i, 'our team ')
                  .replace(/\?/g, ''));
              }
            }
            scanUnits.push(answerRow);
            consumedRows.add(segIndex + 2);
            lastTableRow = trimmed.replace(/\?/g, '');
            continue;
          }
        }
        // A question header over a denial row is a boundary FAQ table —
        // don't scan the question as a standalone claim. Over a YES row it
        // is an affirmative FAQ: rewrite to first person and scan.
        if (/\?/.test(trimmed)
          && /(?:^|\|)\s*(?:\*\*)?(?:no|not (?:served|available|covered|yet)|unavailable|✗|✕)(?:\*\*)?\s*(?:\||$)/i.test((allSegments[segIndex + 2] || '').trim())) {
          lastTableRow = trimmed.replace(/\?/g, '');
          continue;
        }
        if (/\?/.test(trimmed)
          && !/\b(?:local|another|different)\b[^|?]{0,30}\b(?:provider|compan\w*|firm|exterminator)/i.test(trimmed)
          && /(?:^|\|)\s*(?:\*\*)?(?:yes|sure|definitely|certainly|yeah|indeed|you bet)\b(?!\s*,?\s*(?:but\s+)?not\b)(?![^.!?]{0,40}\b(?:local|another|different)\s+(?:provider|compan\w*|firm|exterminator)\w*\b)(?![^|]{0,40}\b(?:local|another|different)\s+(?:provider|compan\w*|firm|exterminator|option)s?\b)(?![^|]{0,40}\bnot from (?:waves|us)\b)/i.test((allSegments[segIndex + 2] || '').trim())) {
          scanUnits.push(`${trimmed
            .replace(/\b(?:do|does|can|could|will|would)\s+(?:you|your\s+\w+|waves\w*)\s+(?:have|carry)\s+/i, 'we offer ')
            .replace(/\b(?:do|does|can|could|will|would|is|are)\s+(?:you|your\s+\w+|waves\w*)\s+/i, 'our team ')
            .replace(/\b(?:do|does)\s+(?:you|waves\w*)\s+serve\?*\s*/i, 'our team serves ')
            .replace(/\bserved\?*/i, 'our team serves')
            .replace(/\?/g, '')} ${(allSegments[segIndex + 2] || '').trim()}`);
          lastTableRow = trimmed.replace(/\?/g, '');
          continue;
        }
      }
      // A separator row marks the row above it as THIS table's header —
      // that also resets a stale header carried over from a previous
      // table separated only by a blank line.
      if (sepLike(trimmed)) {
        tableIntro = lastTableRow.replace(/\?/g, '');
        continue;
      }
      lastTableRow = trimmed;
      if (!tableIntro) {
        scanUnits.push(segment);
      } else if (/\|\s*(?:\*\*)?(?:yes,?\s+but\s+not\s+(?:from|by|through|with|us|waves)\b[^|]{0,60}|yes[^|]{0,40}\bnot from (?:waves|us)\b[^|]{0,20}|no\s*[,.!;:—–][^|]{0,60}|no|not (?:served|available|covered|yet|included|offered)\b(?:(?!(?:schedul|book)\w*\s+(?:(?:your|a|an)\s+)?(?:pest|mosquito|termite|lawn|service|treatment|visit|appointment|online|now|today)|call\s+(?:waves|us|now|today))[^|]){0,40}|not (?:in|within|currently|part of)\b(?:(?!(?:schedul|book)\w*\s+(?:(?:your|a|an)\s+)?(?:pest|mosquito|termite|lawn|service|treatment|visit|appointment|online|now|today)|call\s+(?:waves|us|now|today))[^|]){0,40}|not a (?:service|coverage) area[^|]{0,20}|unavailable[^|]{0,60}|outside\s+(?:our|the)\b[^|]{0,40}|outside\s+(?:service\s+|coverage\s+)?(?:areas?|footprints?)\b[^|]{0,20}|✗|✕)(?:\*\*)?\s*(?:\||$)/i.test(trimmed)
        || FOOTPRINT_DISCLAIMER_RE.test(trimmed)) {
        // A denial cell ("| Naples | No |") marks the row as boundary
        // status, not a claim — scan the row without the header's claim
        // context.
        // A denial cell only exempts a row with no claim of its own —
        // "| Naples | No, but we visit by request |" keeps its header.
        if (SERVICE_CLAIM_CONTEXT_RE.test(trimmed.replace(/[‘’]/g, "'"))) {
          scanUnits.push(`${tableIntro} ${trimmed}`);
        } else scanUnits.push(trimmed);
      } else {
        scanUnits.push(`${tableIntro} ${trimmed}`);
      }
      continue;
    }
    tableIntro = '';
    if (LIST_ITEM_MARKER_RE.test(segment)) {
      const item = segment.replace(LIST_ITEM_MARKER_RE, '');
      // A bullet that is itself a boundary disclaimer must not inherit the
      // claim intro ("Our service areas:" / "- Naples — outside our
      // service area").
      if (FOOTPRINT_DISCLAIMER_RE.test(item)) {
        scanUnits.push(item);
      } else scanUnits.push(listIntro ? `${listIntro} ${item}` : segment);
    } else {
      listIntro = /:\s*$/.test(segment.trim()) ? segment.trim() : '';
      scanUnits.push(segment);
    }
  }
  const sentences = scanUnits.flatMap((segment) => segment.split(FOOTPRINT_SENTENCE_SPLIT_RE));
  // Every offending (city, rendered clause) pair — not just the first —
  // feeds the async LLM refinement pass (footprint-claim-classifier), which
  // may dismiss the finding only if EVERY pair classifies as a non-claim.
  const offenders = [];
  const offenderKeys = new Set();
  for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex += 1) {
    let sentence = sentences[sentenceIndex];
    // Inline wrappers (bold/italic/code/links) render as plain text — strip
    // them up front so the FAQ question checks see the rendered words.
    const faqProbe = sentence
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[*_`]+/g, '');
    // A second-person service question answered "Yes" is a rendered claim
    // ("### Do you serve Naples?" / "Yes.") — rewrite the subject to
    // first person so the claim arms see it. DIY questions ("Can you treat
    // your lawn yourself?") stay reader-directed.
    if (/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s+|\d+\.\s+|\*\*)?(?:do|does|can|could|will|would|is|are)\s+(?:you|your\s+\w+|waves\w*)\b(?:\b(?:St|Ft|Mt)\.|[^.!?])*\b(?:serv|treat|cover|visit|spray|inspect|protect|handl|exterminat|work|operat|available|run|have|has|carry|offer|provid)\w*(?:\b(?:St|Ft|Mt)\.|[^.!?])*\?\**\s*$/i.test(faqProbe)
      && !/\b(?:yourself|your own|diy)\b/i.test(faqProbe)
      && /^\s*(?:(?:yes|sure|definitely|certainly|yeah|indeed|you bet)\b(?!\s*,?\s*(?:but\s+)?not\b)(?![^.!?]{0,40}\b(?:local|another|different)\s+(?:provider|compan\w*|firm|exterminator)\w*\b)|absolutely\b|of course\b|yep\b|we (?:do|are|can|sure do|sure can)\b|no,?\s+but\s+(?:we|waves\w*)\s+(?:can|do|will|might)\s+(?:help|assist|try)\b(?![^.!?]{0,30}\b(?:in|near|around|throughout)\s+\w)(?![^.!?]{0,40}\b(?:local|another|different)\s+(?:provider|compan\w*|firm|exterminator|pro(?:fessional)?|option)s?\b)(?![^.!?]{0,40}\breferrals?\b)(?![^.!?]{0,40}\b(?:someone|somebody)\b)(?![^.!?]{0,40}\b(?:find|choose|pick|select)\s+(?:you\s+)?a\s+(?:provider|compan\w*|pro(?:fessional)?)\b)(?![^.!?]{0,40}\b(?:understand|learn|compare|decide|research|identify|explain|review)\b)|no,?\s+but\s+(?:we|waves\w*)\b[^.!?]{0,40}?\b(?:by request|on request|upon request|if needed|when needed|as needed|case by case)\b|no (?:problem|worries|sweat)\b|no (?:appointment|contract|subscription)s?\s+(?:needed|required|necessary)\b|they (?:do|are)\b)/i.test((sentences[sentenceIndex + 1] || '').replace(/[‘’]/g, "'").replace(/<[^>]+>/g, ' ').replace(/^[\s*_~`>#-]+/, ''))) {
      sentence = faqProbe
        .replace(/\b(?:do|does|can|could|will|would)\s+(?:you|your\s+\w+|waves\w*)\s+(?:have|carry)\s+/i, 'we offer ')
        .replace(/\b(?:do|does|can|could|will|would|is|are)\s+(?:you|your\s+\w+|waves\w*)\s+/i, 'our team ');
    }
    // A boundary FAQ asks about service and then denies it ("Do we serve
    // Naples? No.") — the interrogative sentence is a question, not a
    // claim, when the next sentence opens with a denial.
    // The "No" must be a standalone denial answer ("No." / "No, we…") —
    // affirmative no-prefixed CTAs ("No problem—call today", "No
    // appointment needed") are not denials.
    if (/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s+|\d+\.\s+|\*\*)?(?:do|does|did|can|could|will|would|should|is|are|was|were|need|want|looking)\b(?:\b(?:St|Ft|Mt)\.|[^.!?])*\?\**\s*$/i.test(faqProbe)
      && /^\s*(?:no\s*[.,!;:—–-](?!\s*but\b)|no\s+(?:we|unfortunately|sorry|not)\b|no,?\s+but\b(?![^.!?]{0,30}\b(?:can|do|will|might)\s+(?:help|assist|try)\b)(?![^.!?]{0,40}\b(?:by|on|upon)\s+request\b)(?![^.!?]{0,40}\b(?:if|when|as)\s+needed\b)|yes[^.!?]{0,50}\b(?:but\s+not\s+(?:from|by|through|with)\b|but\s+not\s+(?:us|waves)\b|not\s+from\s+(?:waves|us)|(?:but\s+)?(?:choose|contact|call|try)\s+a\s+local)\b|not\b|nope\b|unfortunately\b|sadly\b|we (?:do not|don'?t|cannot|can'?t)|(?:contact|call|try|choose|find|use)\s+(?:a|an|your)?\s*(?:local|nearby|another|different|licensed))/i.test((sentences[sentenceIndex + 1] || '').replace(/[‘’]/g, "'").replace(/<[^>]+>/g, ' ').replace(/^[\s*_~`>#-]+/, ''))) {
      continue;
    }
    // Semicolon list fragments are rejoined first so "We serve Sarasota;
    // Venice; and Naples" scans as one claim clause, while a semicolon
    // followed by real prose stays a clause boundary (rejoinListSemicolons).
    for (const semiUnit of rejoinListSemicolons(sentence)) {
    for (const clause of semiUnit.split(FOOTPRINT_CLAUSE_SPLIT_RE)) {
      // Leading Markdown markers are stripped before the claim test — the
      // claim regex opens with \b, which can never sit before "#", so a
      // heading like "## Naples pest control services" would otherwise
      // bypass the bare-title arm entirely.
      // Inline wrappers (bold/italics/link syntax) render as plain text —
      // unwrap them so "## **Naples pest control services**" and linked
      // titles hit the claim arms like their bare forms.
      const normalized = clause.replace(/[‘’]/g, "'")
        .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s+|\d+\.\s+)+([\s\S]*?)[.!?]?\s*$/, '$1')
        .replace(/<[^>]{1,60}>/g, ' ')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/\*([^*\n]+)\*/g, '$1')
        .replace(/\b_([^_\n]+)_\b/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
      if (!SERVICE_CLAIM_CONTEXT_RE.test(normalized)) continue;
      // Footprint disclaimers exempt PER CITY, not per clause: in "Naples is
      // outside our service area, Waves serves Tampa" only Naples (the
      // disclaimer's subject, sitting just before the phrase) is exempt —
      // Tampa still flags.
      // ALL disclaimer occurrences, not just the first — "Naples is outside
      // our service area, and Naples remains outside our service area."
      // repeats the honest disclaimer, and each city occurrence must be
      // evaluated against the disclaimer it belongs to.
      const disclaimerRanges = [...normalized.matchAll(new RegExp(FOOTPRINT_DISCLAIMER_RE.source, 'gi'))]
        .map((m) => [m.index, m.index + m[0].length]);
      // Demand arms bind to their own city. When the clause's ONLY claim
      // context is a demand arm (no core claim once demand spans are
      // blanked), a blocked city must sit INSIDE a demand span — "Our
      // Tampa customers ask…" flags, "Our customers ask about Naples
      // termite research" is a topic mention and does not.
      const demandRanges = [...normalized.matchAll(new RegExp(DEMAND_CONTEXT_SOURCE, 'gi'))]
        .map((m) => [m.index, m.index + m[0].length]);
      const demandOnly = demandRanges.length > 0
        && !SERVICE_CLAIM_CONTEXT_RE.test(blankDisclaimers(normalized, demandRanges));
      // A leading geographic range ("From Sarasota down through Naples, the
      // call is one of the most common we get") attaches to the demand
      // phrase — cities inside that leading range count as demand-bound.
      const leadingRange = demandOnly ? normalized.match(/^\s*(?:from\b[^,;.!?]{0,40}?\b(?:to|through|down to|up to|down through|across to)\b[^,;.!?]{0,20}|between\b[^,;.!?]{0,60}|(?:across|throughout)\b[^,;.!?]{0,60}),/i) : null;
      const leadingRangeEnd = leadingRange ? leadingRange[0].length : 0;
      for (const { city, re, negationRe } of cityRes) {
        // EVERY occurrence of the city is examined, not just the first —
        // "Naples is outside our service area — our techs service Naples
        // homes" repeats the city in an affirmative claim after the honest
        // disclaimer. Negation exemptions are occurrence-scoped the same
        // way: only a city INSIDE the negation match's span is the denial's
        // object; a repeat elsewhere in the clause is its own claim.
        const negationRanges = [...normalized.matchAll(new RegExp(negationRe.source, 'gi'))]
          .map((m) => [m.index, m.index + m[0].length]);
        for (const cityMatch of normalized.matchAll(re)) {
          const cityStart = cityMatch.index;
          const cityEnd = cityStart + cityMatch[0].length;
          if (negationRanges.some(([ns, ne]) => cityStart >= ns && cityEnd <= ne)) continue;
          if (demandOnly && cityEnd > leadingRangeEnd
            && !demandRanges.some(([ds, de]) => cityStart >= ds && cityEnd <= de)) continue;
          if (/ County$/.test(city)
            && !/\b(?:serv\w*|treat\w*|cover\w*|visit\w*|protect\w*|handl\w+)\s+(?:[\w.-]+\s+){0,2}$|\b(?:provid|offer|deliver)\w*\s+(?:[\w.-]+\s+){0,3}$/i.test(normalized.slice(0, cityStart))
            && (/\b(?:county-run|government|municipal|state-run|public\s+(?:program|service)|extension|county\s+(?:\w+\s+)?(?:control|programs?|districts?|services?))\b[^.!?]{0,40}$/i.test(normalized.slice(0, cityStart))
              || /^[^.!?]{0,40}\b(?:county-run|government|municipal|state-run|county\s+(?:\w+\s+)?(?:control|programs?|districts?|services?))\b/i.test(normalized.slice(cityEnd)))) {
            continue;
          }
          if (demandOnly && /\b(?:about|regarding)\s+(?:[\w.-]+\s+){0,2}$/i.test(normalized.slice(0, cityStart))) continue;
          // "drains toward Tampa Bay" names the water body, not the city —
          // exempt only "toward(s)" or a motion/orientation verb governing
          // the preposition. Coverage phrasings keep flagging: "treat homes
          // around Tampa Bay" and "From Tampa Bay to Sarasota, our techs
          // treat…" are operating claims on the Tampa Bay area, and so is
          // bare "We treat Tampa Bay".
          if (/^\s+bay\s+(?:humidity|weather|water|winds?|climate|watershed|estuar\w+|tides?|temperatures?|rainfall|storms?)\b(?!-)(?!\s+(?:prone|homes?|properties|lawns?|yards?))/i.test(normalized.slice(cityEnd))) {
            continue;
          }
          if (/^\s+bay\b/i.test(normalized.slice(cityEnd))
            && /(?:\b(?:toward|towards)\s*$|\b(?:drains?|draining|flows?|flowing|runs?|running|slopes?|sloping|leads?|leading|empties|emptying|points?|pointing|looks?|looking|faces?|facing|overlooks?|overlooking)\s+(?:toward|towards|into|to|at|over|across|near|along|around|off|on|from|of)\s*$)/i.test(normalized.slice(0, cityStart))) {
            continue;
          }
          // City BEFORE a disclaimer: exempt within the close window, or
          // across an arbitrarily long pure-list run ("Naples, Fort Myers,
          // …, and Marco Island are outside our service area."). The
          // long-list glue path additionally requires NO claim context
          // BEFORE the city — in "We serve Naples, and Fort Myers, …, are
          // outside our service area." Naples is the claim verb's object,
          // not part of the disclaimer's subject list.
          // City AFTER a disclaimer (disclaimer-FIRST list form): exempt
          // only while the ENTIRE clause tail after that disclaimer is pure
          // list glue — a lowercase claim continuation re-arms the gate.
          const disclaimed = disclaimerRanges.some(([dStart, dEnd]) => {
            if (cityStart < dStart) {
              // Both pre-disclaimer paths require NO claim context before
              // the city — "We serve Naples, even though Naples is outside
              // our service area" contradicts itself, and the nearby
              // disclaimer must not erase the affirmative claim. The prefix
              // is tested with disclaimer spans blanked so an EARLIER
              // disclaimer's own wording ("…service area…") never reads as
              // claim context ("Naples is outside our service area, and
              // Naples remains outside our service area." stays honest).
              {
                const prefix = blankDisclaimers(normalized, disclaimerRanges).slice(0, cityStart);
                if (SERVICE_CLAIM_CONTEXT_RE.test(prefix)
                  && !(/\b(?:sarasota|bradenton|venice|parrish|palmetto|lakewood ranch|north port|port charlotte|osprey|nokomis|ellenton|myakka)\b/i.test(prefix)
                    && /(?:\band|&)\s+(?:[A-Z][\w'.&-]*[\s,]*)*$/.test(prefix)
                    && PRE_DISCLAIMER_GLUE_RE.test(normalized.slice(cityEnd, dStart)))) return false;
              }
              // The stretch BETWEEN the city and the disclaimer must also
              // be claim-free — "Naples customers use our quarterly pest
              // control, an area outside our service area" carries the
              // claim in that gap and the distance alone must not exempt.
              if (SERVICE_CLAIM_CONTEXT_RE.test(normalized.slice(cityEnd, dStart))) return false;
              // A claim AFTER the disclaimer in the same clause re-arms
              // the city ("— outside our service area, but our techs visit
              // by request").
              {
                const tail = blankDisclaimers(normalized, disclaimerRanges).slice(dEnd);
                if (SERVICE_CLAIM_CONTEXT_RE.test(tail)
                  && !/\b(?:sarasota|bradenton|venice|parrish|palmetto|lakewood ranch|north port|port charlotte|osprey|nokomis|ellenton|myakka)\b/i.test(tail)) return false;
              }
              return dStart - cityEnd <= 60
                || PRE_DISCLAIMER_GLUE_RE.test(normalized.slice(cityEnd, dStart));
            }
            return cityStart >= dEnd && DISCLAIMER_LIST_GLUE_RE.test(normalized.slice(dEnd));
          });
          if (disclaimed) continue;
          // Collect instead of returning — every offending (city, clause)
          // pair feeds the LLM refinement pass (see offenders above).
          const offenderKey = `${city}|${normalized}`;
          if (!offenderKeys.has(offenderKey)) {
            offenderKeys.add(offenderKey);
            offenders.push({ city, clause: normalized });
          }
        }
      }
    }
    }
  }
  if (!offenders.length) return null;
  return {
    ...finding('P0', 'OFF_FOOTPRINT_CITY_CLAIM', `Draft makes a service claim naming "${offenders[0].city}", which is outside the Waves service footprint (config/locations CITY_TO_LOCATION). Educational mentions and honest out-of-area disclaimers are fine; service/CTA framing is not.`),
    evidence: offenders,
  };
}

// ── internal-route gate ─────────────────────────────────────────────
// Site-relative link destinations must resolve to routes that actually
// exist — one live draft linked a dead /pest-library/fleas/. The allowlist
// is deliberately CONSERVATIVE: the conversion pages, the hub service pages
// (kept in sync with content-brief-builder's SERVICE_HUB_LINKS — a unit test
// asserts the superset), and the city-service URL patterns the briefs/prompts
// mandate. Everything else parks the draft for review. Brief-mandated links
// (internal_links_to_add, curated operator hub_link) are threaded in per-draft
// via the allowedInternalLinks option — they are binding writer instructions,
// exactly like requiredSourceUrls on the external gate.
// GROUND TRUTH: every entry below was fetched against the live hub on
// 2026-07-29 and returned 200. Four entries were REMOVED in that sweep
// because they 404 — '/lawn-care/', '/mosquito-control/', '/rodent-control/'
// and '/tree-shrub-care/' have no bare hub page (only city-scoped ones, which
// CITY_SERVICE_LINK_RE below already covers). Allowlisting a dead route is
// strictly worse than omitting a live one: it inverts the gate, waving the
// exact dead links it exists to catch straight through to publish. Re-verify
// with a live fetch before adding an entry — never from memory of the astro
// tree, and never to silence a finding.
const ALLOWED_INTERNAL_LINKS = Object.freeze([
  '/',
  '/book/',
  '/contact/',
  '/quote/',
  '/pest-control-quote/',
  '/pest-control-calculator/',
  // hub service pages (superset of content-brief-builder SERVICE_HUB_LINKS)
  '/pest-control-services/',
  '/waveguard-memberships/',
  '/pest-library/',
  '/lawn-care/fertilizer-blackout-manatee-county/',
  '/termite-inspection/',
  // Real page (200, verified 2026-07-29) that was missing here, so a draft
  // linking it was P0'd as an invented route — the same false positive that
  // stalled astro #409 on /quote/. Found by live-auditing every route the seed
  // manifest mandates, not by reading code.
  '/termite-control/',
  // hub pages the legacy writer prompts already reference
  '/service-areas/',
  '/pest-control-deals/',
  '/pest-inspection/',
  '/waves-guarantee/',
  '/faqs/',
]);

// /{service}-{city}-fl/ city-service pages (incl. the city quote pages the
// city-service prompt mandates for CTAs and the Bradenton-only specialty
// slugs the legacy optimizer prompt lists). Alternation is LONGEST-FIRST so
// the captured city slug never swallows a service suffix
// ("pest-control-quote-sarasota" must capture "sarasota", not
// "quote-sarasota"). The city capture is validated against the real
// footprint below — "/pest-control-fort-myers-fl/" is a dead out-of-area
// link, not a pass.
// GROUND TRUTH (verified against wavespestcontrol-astro src/content/services
// on 2026-07-22): every service family below has a page for ALL EIGHT
// published cities — including pest-control-services-{city}-fl and every
// specialty slug. Alternation is LONGEST-FIRST so the captured city slug
// never swallows a service suffix. The capture is validated against
// PAGE_CITY_SLUGS below.
const CITY_SERVICE_LINK_RE = /^\/(?:commercial-pest-control|pest-control-services|pest-control-quote|tree-and-shrub-care|palm-tree-injections|termite-inspection|termite-control|mosquito-control|bed-bug-control|rodent-control|lawn-aeration|pest-control|lawn-care)-([a-z][a-z-]*)-fl\/$/;

// City slugs a generated city-service link may target — the cities that
// actually HAVE published city-service pages (astro-publisher SERVICE_AREAS),
// NOT the broader CITY_TO_LOCATION dispatch footprint: service-area towns
// like Oneco or Gibsonton route to an office but have no /pest-control-*-fl/
// page, so a link there is dead even though the town is served.
const PAGE_CITY_SLUGS = new Set([
  'bradenton', 'lakewood-ranch', 'sarasota', 'venice',
  'north-port', 'palmetto', 'parrish', 'port-charlotte',
]);

function normalizeInternalPath(dest, { keepCase = false } = {}) {
  let p = String(dest || '').trim();
  if (!keepCase) p = p.toLowerCase();
  p = p.split('#')[0].split('?')[0];
  if (!p.startsWith('/')) return null;
  if (p !== '/' && !p.endsWith('/') && !/\.[a-z0-9]{2,5}$/i.test(p)) p += '/';
  return p;
}

// Every site-relative destination in the body: markdown links/images,
// href/src attributes, AND reference-style definitions ("[flea]: /path/") —
// reference links render exactly like inline ones and shipped a dead
// destination would be just as dead. (Absolute URLs are the external gate's
// job.)
// Arms: markdown destinations, QUOTED href/src, reference definitions, and
// UNQUOTED href/src (legal in HTML — `<a href=/pest-library/fleas/>`).
// ctaHref included: <InlineCTA ctaHref="/…"> writes its destination into a
// live anchor, so a root-relative value must pass the same
// UNKNOWN_INTERNAL_ROUTE allowlist as any Markdown/href link — a dead CTA
// route must never publish (Codex #3646 r15 P1).
const RELATIVE_DEST_RE = /\]\(\s*<?\s*(\/[^)\s>]*)|\b(?:href|src|ctaHref)\s*=\s*\{?\s*["'`](\/[^"'`]*)|^[ \t]*\[[^\]^][^\]]*\]:[ \t]+<?(\/[^\s>]*)|\b(?:href|src|ctaHref)\s*=\s*(\/[^\s>"'`]+)/gim;

// EVERY absolute URL in the text — markdown destinations, href/src,
// reference definitions, CommonMark autolinks (<https://…>), and bare GFM
// URLs. Hub-host matches are the dead-route class spelled long-form
// ("https://www.wavespestcontrol.com/pest-library/fleas/" must be policed
// as "/pest-library/fleas/", not waved through by the external gate's host
// allowlist). Other hosts stay the external gate's job.
const HUB_URL_CANDIDATE_RE = /https?:\/\/[^\s)\]>"'`]+/gi;

// Hub PLUS the whole spoke fleet: an absolute URL on any Waves-owned host
// is the dead-route class spelled long-form, and the external gate's host
// allowlist would otherwise wave it through unchecked.
function hubHostSet() {
  const hosts = new Set(['wavespestcontrol.com', 'www.wavespestcontrol.com']);
  try {
    const h = new URL(process.env.ASTRO_HUB_ORIGIN || 'https://www.wavespestcontrol.com').hostname.toLowerCase();
    const bare = h.replace(/^www\./, '');
    hosts.add(bare); hosts.add(`www.${bare}`);
  } catch { /* defaults above */ }
  for (const key of SPOKE_SITE_KEYS || []) {
    const bare = String(key).toLowerCase().replace(/^www\./, '');
    hosts.add(bare); hosts.add(`www.${bare}`);
  }
  return hosts;
}

// Absolute fleet URLs share one origin contract: HTTP(S), a standard port,
// no embedded credentials, and an explicitly allowed fleet host. Callers may
// then compare the returned pathname without erasing unsafe origin details.
function safeFleetUrlPath(value, allowedHosts = hubHostSet()) {
  try {
    const parsed = new URL(String(value || '').trim());
    const standardPort = !parsed.port
      || (parsed.protocol === 'https:' && parsed.port === '443')
      || (parsed.protocol === 'http:' && parsed.port === '80');
    if (!/^https?:$/.test(parsed.protocol)
      || !standardPort
      || parsed.username
      || parsed.password
      || !allowedHosts.has(parsed.hostname.toLowerCase())) return null;
    return parsed.pathname || '/';
  } catch {
    return null;
  }
}

// Every internal-route candidate in the text, normalized. Shared by the
// gate and by the refresh grandfathering pass over the prior live body.
// Every internal link destination the body RENDERS — the same text
// preparation and extraction internalRouteFinding uses (the PR poller
// rechecks related-post liveness on it at merge time, Codex r2 on #5272),
// plus reference-style links resolved through the multi-line-aware
// definition parser (Codex r4 on #5272: `[ants][fire]` + a `[fire]:`
// definition whose destination sits on the next line).
function renderedInternalDestinations(body) {
  // Block context (blockquote depth, list membership) is kept for the
  // definition parser: a definition started by a container transition
  // ("> [fire]:") resolves as the publisher resolves it (Codex r6 on #5272).
  const { text: base, depths, inList } = blankNonRenderedMarkdownWithDepths(String(body || ''));
  const text = blankExpressionStringLiterals(base, { attrValues: false });
  // Definitions are metadata: an UNUSED "[fire]: /path/" renders nothing, so
  // destinations are collected with definitions blanked, and a definition
  // counts only through a reference that resolves to it (Codex r9 on #5272).
  const rendered = blankReferenceDefinitions(text, { depths, inList });
  const dests = collectInternalDestinations(rendered).map((d) => d.dest);
  const defs = markdownReferenceDefinitions(text, { depths, inList });
  for (const span of eachMarkdownLink(rendered)) {
    if (span.isImage || span.kind === 'inline' || span.kind === 'malformed') continue;
    const tail = span.kind === 'reference' ? rendered.slice(span.refStart, span.refEnd + 1) : '';
    const label = normalizeReferenceLabel(tail || rendered.slice(span.labelStart + 1, span.labelEnd));
    if (label && defs.has(label)) dests.push(defs.get(label));
  }
  return [...new Set(dests)];
}

function collectInternalDestinations(text) {
  const s = String(text || '');
  const dests = [];
  let m;
  // Quoted attr VALUES are display text (<div title='<InlineCTA
  // ctaHref="/x/" />'> renders no anchor) — a match STARTING inside one is
  // skipped. Link-carrying values (href/src/ctaHref) stay readable so the
  // absolute arm still validates real destinations (Codex #3646 r19+r25).
  const attrMasked = maskJsxAttrQuotes(s, { keepValuesOf: new Set(['href', 'src', 'ctaHref']) });
  const rel = new RegExp(RELATIVE_DEST_RE.source, RELATIVE_DEST_RE.flags);
  while ((m = rel.exec(s)) !== null) {
    if (attrMasked[m.index] !== s[m.index]) continue;
    dests.push({ dest: m[1] || m[2] || m[3] || m[4], host: null, safeOrigin: true });
  }
  const abs = new RegExp(HUB_URL_CANDIDATE_RE.source, HUB_URL_CANDIDATE_RE.flags);
  const hubHosts = hubHostSet();
  while ((m = abs.exec(s)) !== null) {
    // Absolute candidates inside quoted attr DISPLAY text (title="https://…")
    // render nothing either (Codex #3646 r25 P1). Real href/src values are
    // caught the same way here — the attr mask blanks all quoted values —
    // but an absolute hub URL in an href is equally reachable through the
    // markdown/reference arms when rendered, and a title-text URL must not
    // block a draft; skip masked positions.
    if (attrMasked[m.index] !== s[m.index]) continue;
    // Bare URLs in prose drag trailing punctuation into the match
    // ("…/contact/, then…") — trim it so a valid allowlisted route never
    // normalizes to "/contact/," and false-parks the draft.
    const raw = m[0].replace(/[),.;:!?'"\]]+$/, '');
    try {
      const u = new URL(raw);
      if (hubHosts.has(u.hostname.toLowerCase())) {
        dests.push({
          dest: u.pathname || '/',
          host: u.hostname.toLowerCase(),
          safeOrigin: safeFleetUrlPath(raw, hubHosts) != null,
        });
      }
    } catch { /* malformed URL — the external gate owns it */ }
  }
  const normalized = [];
  for (const item of dests) {
    const { dest, host, safeOrigin } = item;
    // Resolve dot segments FIRST — browsers resolve "/images/../x/" to
    // "/x/", so the /images/ exemption must see the resolved path or a
    // dot-segment link reopens the dead-route class.
    let resolved = dest;
    try { resolved = new URL(dest, 'https://resolve.invalid').pathname || dest; } catch { /* keep raw */ }
    // Anchor-only and in-repo image references are not routes.
    if (resolved.startsWith('/images/')) continue;
    const norm = normalizeInternalPath(resolved);
    if (norm) normalized.push({ dest, norm, exact: normalizeInternalPath(resolved, { keepCase: true }), host, safeOrigin });
  }
  return normalized;
}

/**
 * isKnownGoodInternalRoute(dest) → boolean
 *
 * True when a site-relative destination is a route this repo can PROVE exists:
 * an allowlist entry, or a city-service URL whose city actually has a
 * published page. This is the same test internalRouteFinding applies below —
 * exported so the brief builder can refuse to MANDATE a route the gate would
 * reject, instead of handing the writer a dead link plus an exemption for it.
 *
 * Absolute hub URLs and dot segments normalize first, matching the body scan.
 */
function isKnownGoodInternalRoute(dest) {
  let candidate = String(dest || '');
  if (!candidate) return false;
  try {
    const u = new URL(candidate);
    if (!hubHostSet().has(u.hostname.toLowerCase())) return false; // off-site: not ours to vouch for
    candidate = u.pathname || '/';
  } catch { /* not absolute — use as-is */ }
  let resolved = candidate;
  try { resolved = new URL(candidate, 'https://resolve.invalid').pathname || candidate; } catch { /* keep raw */ }
  const norm = normalizeInternalPath(resolved);
  if (!norm) return false;
  if (new Set(ALLOWED_INTERNAL_LINKS).has(norm)) return true;
  const citySlug = CITY_SERVICE_LINK_RE.exec(norm)?.[1];
  return Boolean(citySlug && PAGE_CITY_SLUGS.has(citySlug));
}

// exemptRouteCounts: refresh grandfathering, by OCCURRENCE COUNT — a refresh
// that preserves one legacy /old/ link must not thereby earn a free pass to
// ADD more links to that dead route; only up to the prior body's count of
// each route is preserved-legacy (see uncatalogedComponentFinding).
function internalRouteFinding(body, allowedInternalLinks = [], exemptRouteCounts = null, relatedPostLinks = [], relatedPostHosts = [], relatedPostLinksLive = true, staleRelatedPostLinks = []) {
  // Non-rendered content carries no live links: a fenced or commented
  // example (<InlineCTA ctaHref="/example-only/">, a code-block href) must
  // not flag UNKNOWN_INTERNAL_ROUTE — the same masking the component
  // validators apply (Codex #3646 r18 P1). Length-preserving.
  // Expression STRINGS are inert prose ({'<InlineCTA ctaHref=…/>'})
  // — masked before route collection (attr VALUES kept: href/src/ctaHref
  // are read from them; display-text matches are position-filtered in
  // collectInternalDestinations). (Codex #3646 r22 P1.)
  const text = blankExpressionStringLiterals(blankNonRenderedMarkdown(String(body || '')), { attrValues: false });
  if (!text.trim()) return null;
  const allowed = new Set(ALLOWED_INTERNAL_LINKS);
  for (const link of Array.isArray(allowedInternalLinks) ? allowedInternalLinks : []) {
    // Briefs may mandate a link as an ABSOLUTE hub URL; body occurrences
    // normalize to pathnames, so the allowance must too or it silently
    // never matches.
    let candidate = String(link || '');
    try {
      const u = new URL(candidate);
      if (hubHostSet().has(u.hostname.toLowerCase())) candidate = u.pathname || '/';
    } catch { /* not absolute — use as-is */ }
    const norm = normalizeInternalPath(candidate);
    if (!norm) continue;
    // A brief-supplied CITY-SERVICE link still has to be a real page — a
    // brief bug ("/pest-control-oneco-fl/" for a served town with no page)
    // must not become an allowance for a dead link.
    const allowanceCity = CITY_SERVICE_LINK_RE.exec(norm)?.[1];
    if (allowanceCity && !PAGE_CITY_SLUGS.has(allowanceCity)) continue;
    allowed.add(norm);
  }
  // Related-post paths match with their canonical case: blog slugs are
  // lowercase and static routes need not resolve another casing, so
  // "/Termite/Swarmers/" must not ride the allowance for "/termite/swarmers/".
  const relatedList = Array.isArray(relatedPostLinks) ? relatedPostLinks : [];
  const relatedPaths = new Set(relatedList.map((link) => normalizeInternalPath(link, { keepCase: true })).filter(Boolean));
  const relatedLower = new Set(relatedList.map((link) => normalizeInternalPath(link)).filter(Boolean));
  // Frozen related paths that failed the publish-time liveness recheck
  // (unpublished, noindexed or moved since compose): always denied.
  const staleRelated = new Set((Array.isArray(staleRelatedPostLinks) ? staleRelatedPostLinks : [])
    .map((link) => normalizeInternalPath(link)).filter(Boolean));
  const allowedRelatedHosts = new Set();
  for (const value of Array.isArray(relatedPostHosts) ? relatedPostHosts : []) {
    let host = String(value || '').trim().toLowerCase();
    try { host = new URL(host.includes('://') ? host : `https://${host}`).hostname.toLowerCase(); } catch { continue; }
    const bare = host.replace(/^www\./, '');
    if (!SPOKE_SITE_KEYS.includes(bare)) continue;
    allowedRelatedHosts.add(bare);
    allowedRelatedHosts.add(`www.${bare}`);
  }
  const seenCounts = new Map();
  for (const { dest, norm, exact, host, safeOrigin } of collectInternalDestinations(text)) {
    if (staleRelated.has(norm)) {
      return finding('P0', 'UNKNOWN_INTERNAL_ROUTE', `Draft links related-post path "${dest}", which is no longer live (unpublished, noindexed or moved since this brief was composed).`);
    }
    if (relatedLower.has(norm) && !relatedPaths.has(exact)) {
      return finding('P0', 'UNKNOWN_INTERNAL_ROUTE', `Draft links related-post path "${dest}" with different capitalization than the verified route; use the exact path from the brief.`);
    }
    if (relatedPaths.has(exact)) {
      // A relative candidate renders on the current publish host. An absolute
      // candidate must name that same frozen host; a path match alone must not
      // turn a hub allowance into permission for a spoke URL (or vice versa).
      // relatedPostLinksLive=false means the publish target drifted after
      // this list was frozen (e.g. SPOKE_BLOG_NETWORK_ENABLED flipped after
      // compose) — the path was verified live on the FROZEN host only, so
      // every reference to it, relative or absolute, is quarantined as
      // denied here rather than falling through to the generic
      // allowedInternalLinks check below, which does no host verification
      // at all and could otherwise admit it via draft.checked_existing_routes
      // as a dead hub link (Codex #4984 r6+ P1).
      if (relatedPostLinksLive && (!host || (safeOrigin && allowedRelatedHosts.has(host)))) continue;
      return finding('P0', 'UNKNOWN_INTERNAL_ROUTE', host
        ? `Draft links related-post path "${dest}" on host "${host}", which is not the brief's frozen publish host.`
        : `Draft links related-post path "${dest}", which is no longer a live target after the publish routing changed since this brief was composed.`);
    }
    if (allowed.has(norm)) continue;
    const seen = (seenCounts.get(norm) || 0) + 1;
    seenCounts.set(norm, seen);
    if (exemptRouteCounts && seen <= (exemptRouteCounts.get(norm) || 0)) continue;
    const citySlug = CITY_SERVICE_LINK_RE.exec(norm)?.[1];
    if (citySlug && PAGE_CITY_SLUGS.has(citySlug)) continue;
    return finding('P0', 'UNKNOWN_INTERNAL_ROUTE', `Draft links to "${dest}", which is not on the internal-route allowlist, a brief-mandated link, or a known city-service URL pattern — invented internal routes ship as dead links. Use the allowlisted targets or the brief's internal_links_to_add.`);
  }
  return null;
}

// Every rendered Markdown image occurrence for libraryPhotoAttributionUrls
// below — inline (`![alt](dest)`), full/collapsed reference
// (`![alt][ref]`, `![alt][]`), and shortcut (bare `![alt]`, not followed by
// `(` or `[`, resolved via a same-named reference definition). Fail-closed
// direction only (see the P1 note below): a missed image form under-allows
// its attribution links, it never over-allows an attacker URL.
const BODY_IMAGE_INLINE_RE = /!\[[^\]]*\]\(([^)\s]+)[^)]*\)/g;
const BODY_IMAGE_REFERENCE_RE = /!\[([^\]]*)\]\[([^\]]*)\]/g;
const BODY_IMAGE_SHORTCUT_RE = /!\[([^\]]*)\](?!\(|\[)/g;

// Source-page + license-deed URLs of every licensed-library photo the
// rendered body embeds (licensed-photo-library.libraryPhotoBySrc). Codex r5
// on #5216 (pre-push fallback review): the quality gate's own
// checkPhotoSlotsLicensedOnly (collectBodyImageOccurrences) is the
// authoritative "does the publisher accept this photo" answer, and it now
// reuses the publisher's own bodyImageRefs — full/collapsed reference and
// shortcut forms included, not just inline. This scan widens to match that
// (on top of the original inline-only regex) so their attribution links are
// allowed here too, instead of hard-failing a fully compliant draft as
// DISALLOWED_EXTERNAL_LINK. It stays a LOCAL regex scan, not a require of
// astro-publisher: this module is required by astro-publisher at load time
// AND is exercised, unlike the quality gate's identification-only path, on
// EVERY evaluate() call — a hard runtime dependency here would throw in
// every caller that stubs astro-publisher as a partial mock (dozens of
// autonomous-runner tests). Under-matching only narrows the allowlist (fail
// closed, never leaks an attacker-controlled URL — the pushed URLs always
// come from the fixed catalog, not the body).
function libraryPhotoAttributionUrls(body) {
  const { libraryPhotoBySrc } = require('./licensed-photo-library');
  const urls = [];
  const rendered = blankNonRenderedMarkdown(String(body || ''));
  for (const m of rendered.matchAll(BODY_IMAGE_INLINE_RE)) {
    const photo = libraryPhotoBySrc(m[1]);
    if (photo) urls.push(photo.source_page, photo.license_url);
  }
  const refDefs = markdownReferenceDefinitions(rendered);
  const resolveByLabel = (rawLabel) => {
    const label = normalizeReferenceLabel(rawLabel || '');
    const dest = label && refDefs.get(label);
    return dest && libraryPhotoBySrc(dest);
  };
  for (const m of rendered.matchAll(BODY_IMAGE_REFERENCE_RE)) {
    const photo = resolveByLabel(m[2] || m[1]); // collapsed `![alt][]` resolves via alt
    if (photo) urls.push(photo.source_page, photo.license_url);
  }
  for (const m of rendered.matchAll(BODY_IMAGE_SHORTCUT_RE)) {
    const photo = resolveByLabel(m[1]);
    if (photo) urls.push(photo.source_page, photo.license_url);
  }
  return urls;
}

// ── C2 frontmatter links: next_steps / related_posts (Codex r2 on #5216) ──
// These fields render on the published post exactly like body links, so
// they are judged by the SAME chokepoints body links go through — never a
// parallel validator. evaluate() turns each next_steps entry into the body
// link it renders as, "[label](href)", and feeds that block to every
// customer-copy scan (compliance, price, brand, citation …) and to
// internalRouteFinding. What the body guard cannot see is checked here:
// the entry SHAPE (array, label + href, max 4) and the publish HOST of an
// absolute href — internalRouteFinding reduces any fleet URL to its
// pathname (hubHostSet deliberately holds every spoke), so a hub post's
// "https://<spoke>/contact/" would otherwise pass as "/contact/".
// A refresh never ships these (publishRefresh freezes frontmatter apart
// from the editable meta fields), so evaluate() skips them there.
const NEXT_STEPS_MAX = 4;
// Characters that would let a label or href break out of the synthesized
// "[label](href)" link and forge a different one.
const NEXT_STEP_LABEL_UNSAFE_RE = /[[\]\r\n]/;
const NEXT_STEP_HREF_UNSAFE_RE = /[\s()<>[\]]/;
function publishHostSet(publishHosts) {
  const hosts = new Set();
  for (const value of Array.isArray(publishHosts) ? publishHosts : []) {
    let host = String(value || '').trim().toLowerCase();
    try { host = new URL(host.includes('://') ? host : `https://${host}`).hostname.toLowerCase(); } catch { continue; }
    const bare = host.replace(/^www\./, '');
    hosts.add(bare);
    hosts.add(`www.${bare}`);
  }
  return hosts;
}
function nextStepsLinkMarkdown(frontmatter) {
  const steps = Array.isArray(frontmatter?.next_steps) ? frontmatter.next_steps : [];
  return steps
    .filter((step) => step && typeof step.label === 'string' && typeof step.href === 'string')
    .map((step) => `[${step.label.trim()}](${step.href.trim()})`)
    .join('\n\n');
}
function nextStepEntryFinding(step, hosts) {
  const label = typeof step?.label === 'string' ? step.label.trim() : '';
  const href = typeof step?.href === 'string' ? step.href.trim() : '';
  if (!label || !href) return finding('P0', 'NEXT_STEPS_INVALID', 'Every frontmatter next_steps entry needs a non-empty label and href.');
  if (NEXT_STEP_LABEL_UNSAFE_RE.test(label) || NEXT_STEP_HREF_UNSAFE_RE.test(href)) {
    return finding('P0', 'NEXT_STEPS_INVALID', `next_steps entry "${label}" carries link syntax or whitespace in its label/href — use plain label text and a bare path.`);
  }
  if (href.startsWith('/') && !href.startsWith('//')) return null; // renders on the publish host
  // Absolute: the SAME fleet-origin contract as every other absolute link,
  // but against ONLY the brief's resolved publish host — never the whole
  // fleet.
  if (!hosts.size || !safeFleetUrlPath(href, hosts)) {
    return finding('P0', 'UNKNOWN_INTERNAL_ROUTE', `next_steps href "${href}" is not a path on this post's publish host — use a root-relative path like "/contact/".`);
  }
  return null;
}
function nextStepsFrontmatterFinding(frontmatter, { publishHosts = [] } = {}) {
  const steps = frontmatter?.next_steps;
  if (steps == null) return null;
  if (!Array.isArray(steps)) return finding('P0', 'NEXT_STEPS_INVALID', 'frontmatter next_steps must be an array of { label, href } entries.');
  if (steps.length > NEXT_STEPS_MAX) return finding('P0', 'NEXT_STEPS_INVALID', `frontmatter next_steps has ${steps.length} entries; the maximum is ${NEXT_STEPS_MAX}.`);
  const hosts = publishHostSet(publishHosts);
  for (const step of steps) {
    const bad = nextStepEntryFinding(step, hosts);
    if (bad) return bad;
  }
  return null;
}
// related_posts is the Astro rail's hand-picked id list: each entry must be
// EXACTLY one of the brief's verified related-post paths, and it obeys the
// same publish-time liveness result the body-link guard consumes
// (staleRelatedPostLinks / relatedPostLinksLive from _deriveGuardrailOptions)
// — a stale path, or any path once the publish routing drifted, is denied
// with the same P0 the body guard raises for a body link to it.
function relatedPostsFrontmatterFinding(frontmatter, { relatedPostLinks = [], relatedPostLinksLive = true, staleRelatedPostLinks = [] } = {}) {
  const posts = frontmatter?.related_posts;
  if (posts == null) return null;
  if (!Array.isArray(posts)) return finding('P0', 'RELATED_POSTS_INVALID', 'frontmatter related_posts must be an array of related-post paths from the brief.');
  const verified = new Set((Array.isArray(relatedPostLinks) ? relatedPostLinks : []).filter((v) => typeof v === 'string'));
  const stale = new Set((Array.isArray(staleRelatedPostLinks) ? staleRelatedPostLinks : [])
    .map((link) => normalizeInternalPath(link)).filter(Boolean));
  for (const entry of posts) {
    if (typeof entry !== 'string' || !entry.trim()) return finding('P0', 'RELATED_POSTS_INVALID', 'Every frontmatter related_posts entry must be a non-empty path string.');
    if (!verified.has(entry)) {
      return finding('P0', 'UNKNOWN_INTERNAL_ROUTE', `frontmatter related_posts entry "${entry}" is not one of the brief's verified related posts (exact path required).`);
    }
    if (stale.has(normalizeInternalPath(entry))) {
      return finding('P0', 'UNKNOWN_INTERNAL_ROUTE', `frontmatter related_posts entry "${entry}" is no longer live (unpublished, noindexed or moved since this brief was composed).`);
    }
    if (!relatedPostLinksLive) {
      return finding('P0', 'UNKNOWN_INTERNAL_ROUTE', `frontmatter related_posts entry "${entry}" is no longer a live target after the publish routing changed since this brief was composed.`);
    }
  }
  return null;
}

// Normalize service/topic value(s) to candidate FAQ_BLOCKED_SERVICES ids. The
// ids are lowercase/singular/hyphenated ('rodent', 'bed-bug'), but legacy blog
// `tag` values are display-cased plurals ("Rodents", "Bed Bugs", "Cockroaches").
// Accepts a string OR an array of fields (e.g. [category, tag]) so a row whose
// `category` is the broad Astro value ("pest-control") but whose real topic is
// on `tag` ("Rodents") is still covered. Lowercase, hyphenate spaces, and try
// de-pluralized forms so those match.

// Canonical-tag → blocked-service aliases. blog-writer's normalizeTag()
// collapses raw topics into a closed canonical tag set ("Roaches",
// "Stinging Insects", …); two of those canonical forms do NOT reduce to a
// blocklist id via lowercase/de-pluralize alone, so without these aliases a
// cockroach or wasp post tagged with its canonical tag would get the
// FAQ-required prompt AND bypass the publish-time FAQ_BLOCKED_SERVICE guard.
// (Rodents/Termites/Spiders/Bed Bugs/Lawn Pests reduce to their blocked ids
// already.) Data-driven here — the single-sourced module — so every consumer
// of isFaqBlockedService/blockedServiceCandidates inherits the mapping.
const BLOCKED_SERVICE_ALIASES = new Map([
  ['roaches', 'cockroach'], // canonical blog tag "Roaches"
  ['roach', 'cockroach'],
  ['roache', 'cockroach'], // defensive: 'roaches' de-'s' form
  ['palmetto-bug', 'cockroach'],
  ['stinging-insects', 'wasp'], // canonical blog tag "Stinging Insects"
  ['stinging-insect', 'wasp'],
  // Lawn pests by name → the blocked lawn-pest id. A chinch-bug topic is a
  // lawn-pest topic; without these a "chinch bugs" question or tag carries
  // only the broad service 'lawn' and keeps its FAQ.
  ['chinch-bug', 'lawn-pest'],
  ['sod-webworm', 'lawn-pest'],
  ['mole-cricket', 'lawn-pest'],
  ['grub', 'lawn-pest'],
  ['armyworm', 'lawn-pest'],
]);

function blockedServiceCandidates(service) {
  const raw = Array.isArray(service) ? service : [service];
  const out = new Set();
  for (const s of raw) {
    const base = String(s || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
    if (!base) continue;
    out.add(base);
    if (base.endsWith('es')) out.add(base.slice(0, -2)); // Cockroaches → cockroach
    if (base.endsWith('s')) out.add(base.slice(0, -1)); // Rodents → rodent, Bed Bugs → bed-bug
  }
  // Map canonical-tag forms onto their blocked service id (Roaches→cockroach,
  // Stinging Insects→wasp) AFTER normalization so any input casing/plurality
  // that reduces to an alias key picks up the alias target too.
  for (const candidate of [...out]) {
    const alias = BLOCKED_SERVICE_ALIASES.get(candidate);
    if (alias) out.add(alias);
  }
  return [...out];
}

/**
 * isFaqBlockedService(service) → bool — single source of truth for "this
 * topic must NOT get an FAQ section". Accepts the same string-or-array input
 * as the publish-time guard (e.g. [post.category, post.tag]) and applies the
 * same normalization (lowercase, hyphenate, de-pluralize). Exported so the
 * GENERATOR side (blog-writer prompt, writer-agent-config) and the quality
 * gate condition on the exact blocklist this module enforces at publish —
 * the two sides can never drift.
 */
function isFaqBlockedService(service) {
  return blockedServiceCandidates(service).some((c) => FAQ_BLOCKED_SERVICES.has(c));
}

function faqBlockedFinding(body, service) {
  if (!isFaqBlockedService(service)) return null;
  if (/\b(faq|frequently asked|common questions)\b/i.test(String(body || ''))) {
    const label = Array.isArray(service) ? service.filter(Boolean).join('/') : service;
    return finding('P0', 'FAQ_BLOCKED_SERVICE', `Service "${label}" is on the FAQ-blocked list — remove the FAQ section.`);
  }
  return null;
}

function keywordStuffingFinding(body, primaryKeyword) {
  const kw = String(primaryKeyword || '').trim().toLowerCase();
  if (!kw) return null;
  const text = String(body || '').toLowerCase();
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 50) return null; // too short to judge density
  // Count keyword occurrences (phrase match).
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const occurrences = (text.match(new RegExp(`\\b${escaped}\\b`, 'g')) || []).length;
  const kwWordCount = kw.split(/\s+/).length;
  const density = (occurrences * kwWordCount) / words.length;
  if (density > KEYWORD_DENSITY_MAX) {
    return finding('P2', 'KEYWORD_STUFFING', `Primary keyword density ${(density * 100).toFixed(1)}% exceeds ${(KEYWORD_DENSITY_MAX * 100)}% (${occurrences} occurrences in ${words.length} words).`);
  }
  return null;
}

// ── Stock AI phrases (P2 AI_TELL_PHRASES) ─────────────────────────────────
// Multi-word tells from the owner's Banned-AI-Words sheet (Drive audit
// 2026-11-02, finding B). Deliberately NOT the whole 126-entry sheet: 59 of
// those are normal words on the live site ("landscape", "critical",
// "ensure"), so only phrases that are never ordinary pest/lawn copy are
// listed. Advisory only (P2): it rides the redraft feedback and the run's
// content_guardrails_result, and never parks or blocks a publish.
const AI_TELL_PHRASES = [
  'delve into', 'dive into', 'deep dive', 'look no further',
  "we've got you covered", 'peace of mind', "today's digital age",
  "it's important to note", "it's worth mentioning", "it's interesting to note",
  "it's crucial to note", 'it should be noted', 'in a nutshell', 'to sum up',
  'in summary', 'in this article', 'in essence', 'one might argue',
  'fascinating world', 'explore the world of', 'breath of fresh air',
  'break the bank', 'breaking the bank', 'top-notch', 'a testament to',
  'tapestry of', 'embark on',
];

// Words are joined by whitespace/hyphen runs (a phrase split across a line
// break or typed "top notch" still matches); a straight or curly apostrophe
// both match. Word boundaries on both ends, case-insensitive.
function aiTellPattern(phrase) {
  return phrase
    .split(/[\s-]+/)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, "['\u2019]"))
    .join('[\\s-]+');
}
const AI_TELL_RE = new RegExp(
  `(?<![\\w'\u2019-])(?:${AI_TELL_PHRASES.map(aiTellPattern).join('|')})(?![\\w\u2019-])`,
  'gi',
);

// Matched text back to the canonical list entry for the message.
function canonicalAiTellPhrase(matched) {
  const flat = (x) => x.toLowerCase().replace(/\u2019/g, "'").replace(/[\s-]+/g, ' ');
  const norm = flat(matched);
  return AI_TELL_PHRASES.find((p) => flat(p) === norm) || norm;
}

function aiTellPhraseFinding(body, editableMeta = '') {
  const rendered = [
    blankToRenderedText(blankNonRenderedMarkdown(String(body || ''))),
    blankToRenderedText(String(editableMeta || '')),
  ].join('\n\n');
  const found = new Set();
  for (const m of rendered.matchAll(AI_TELL_RE)) found.add(canonicalAiTellPhrase(m[0]));
  if (!found.size) return null;
  const list = [...found].map((p) => `"${p}"`).join(', ');
  return finding('P2', 'AI_TELL_PHRASES', `Draft uses stock AI phrases: ${list}. Rewrite them in plain neighbor-to-neighbor wording (nudge only, never a publish blocker).`);
}

// ── Product / inventory claims (P1 PRODUCT_CLAIM) ─────────────────────────
// Autonomous drafts have repeatedly asserted professional product names,
// active-ingredient mechanisms, and "what our techs carry" inventory claims
// that nothing in content-ops/facts-bank/ supports (Codex flagged Advion/
// indoxacarb + "which is what our techs carry" on astro PR #383). Product
// facts are never in the brief facts_pack, so in this lane they are
// UNVERIFIABLE by construction: block them all. Consumer-brand "don't spray
// Raid/Ortho" warnings stay legal — the lists below cover professional
// products and active ingredients only.
const PRO_PRODUCT_TERMS = [
  'advion', 'termidor', 'taurus sc', 'alpine wsg', 'temprid',
  'demand cs', 'suspend sc', 'suspend polyzone', 'talstar', 'maxforce',
  'optigard', 'arilon', 'intice',
  'essentria', 'sentricon', 'trelona', 'altriset', 'terro pro',
];
// Brand names that are ALSO ordinary English words ("use these steps in
// tandem", "phantom ants", "on the premises", "a vendetta against roaches").
// Bare word matching P1'd valid prose, so these only count as products when
// adjacent to a product noun/formulation.
const AMBIGUOUS_PRODUCT_TERMS = ['phantom', 'premise', 'tandem', 'vendetta'];
const PRODUCT_NOUN_TERMS = ['insecticide', 'termiticide', 'pesticide', 'aerosol', 'foam', 'gel', 'bait', 'granules?', 'spray', 'dust', 'label', 'sc', 'wsg', 'wg', 'xt'];
const PRODUCT_NOUN_SRC = `(?:${PRODUCT_NOUN_TERMS.join('|')})`;
// Round-9 (Codex P2): reading/following the LABEL is the compliance
// language the writer prompt REQUIRES ("our technicians use the product
// label to choose safe placement") — never an inventory claim. 'label'
// stays in PRODUCT_NOUN_SRC for brand adjacency ("the Premise label"),
// but the inventory branch excludes it, and an inventory noun that is
// itself modifying "label(s)" ("the product label", "the bait label") is
// a label reference, not carried inventory.
const INVENTORY_PRODUCT_NOUN_SRC = `(?:${PRODUCT_NOUN_TERMS.filter((t) => t !== 'label').join('|')})`;
const ACTIVE_INGREDIENT_TERMS = [
  'indoxacarb', 'fipronil', 'dinotefuran', 'imidacloprid', 'bifenthrin',
  'hydramethylnon', 'abamectin', 'avermectin', 'thiamethoxam', 'clothianidin',
  'cyfluthrin', 'deltamethrin', 'lambda-cyhalothrin', 'cyhalothrin',
  'permethrin', 'cypermethrin', 'esfenvalerate', 'chlorfenapyr', 'novaluron',
  'pyriproxyfen', 'methoprene', 'hexaflumuron', 'noviflumuron', 'sulfluramid',
  'chlorantraniliprole',
];
const INVENTORY_CLAIM_RES = [
  // "our techs carry/use/rely on … <some product/formulation>" — the verb
  // alone is NOT a violation ("our technicians use moisture meters", "our
  // team uses inspection notes"); it must be about a pesticide product.
  // Named brands/ingredients after these verbs are caught by the brand and
  // ingredient branches regardless.
  // The product noun must be the OBJECT of the verb (a few determiner/
  // adjective words at most) — "carry more than one bait" blocks, while
  // "use inspection notes to decide where bait should go" stays legal.
  new RegExp(`\\b(?:our|waves(?:'s?)?)\\s+(?:techs?|technicians?|team|pros?|crews?)\\s+(?:carry|carries|use|uses|apply|applies|stock|stocks|lean\\s+on|rely|relies|prefer|prefers|spray|sprays|trust|trusts)\\b(?:\\s+on)?(?:\\s+[\\w'’-]+){0,3}?\\s+(?:${INVENTORY_PRODUCT_NOUN_SRC}|baits?|gels?|products?|formulations?|chemicals?)\\b(?!\\s+labels?\\b)`, 'i'),
  // Anaphoric inventory claims — "what our techs carry", "which is what our
  // techs use" — always refer back to a just-named product; keep unconditional.
  /\bwhat\s+(?:our|the)\s+(?:techs?|technicians?|team|pros?)\s+(?:carry|carries|use|uses)\b/i,
  /\bwhich\s+is\s+what\s+(?:our\s+(?:techs?|technicians?|team)|we)\s+(?:carry|carries|use|uses)\b/i,
];

// A professional product named as a TOPIC ("Sentricon in Southwest Florida")
// is legitimate informational content; the violation is naming it in a
// recommendation / usage / inventory context ("the gel pros reach for is
// Advion", "grab some Advion", "which is what our techs carry"). Active
// ingredients get no such carve-out — mechanism-level specifics are never in
// the facts bank and homeowners don't search them.
// choose/select forms (round 9): "Choose Advion for ants" / "select
// Termidor along the slab" are recommendations by different wording.
const PRODUCT_CONTEXT_VERBS_SRC = "(?:use[sd]?|using|appl(?:y|ies|ied|ying)|plac(?:e[sd]?|ing)|put(?:s|ting)?\\s+(?:out|down)|grabs?|bu(?:y|ys|ying)|pick(?:s|ing)?\\s+up|recommend\\w*|carr(?:y|ies|ying)|reach(?:es)?\\s+for|lean[s]?\\s+on|trusts?|sprays?|spraying|treats?\\s+with|choos(?:e|es|ing)|chose(?:n)?|select(?:s|ed|ing)?)";

function productClaimFinding(text) {
  const s = String(text || '');
  for (const term of ACTIVE_INGREDIENT_TERMS) {
    const re = new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i');
    if (re.test(s)) {
      return finding('P1', 'PRODUCT_CLAIM', `Names the active ingredient "${term}" — mechanism-level product facts are not in the facts bank and cannot ship in autonomous content. Describe the product class generically (e.g. "a slow-acting sugar-based bait gel labeled for indoor use") and defer specifics to the label.`);
    }
  }
  const brandAlt = PRO_PRODUCT_TERMS.map(escapeRegExp).join('|');
  // Context that turns a brand TOPIC into a recommendation/endorsement/usage
  // claim: usage verbs before the brand; endorsement, EFFICACY ("works best",
  // "kills ants quickly"), or PASSIVE-USAGE ("is applied in pea-sized dabs")
  // phrasing after it. A bare brand mention with none of these stays legal
  // (informational topic).
  const POST_BRAND_CLAIM_SRC = [
    'is\\s+what', 'which\\s+is\\s+what', 'pro\\s+choice', 'go-?to', 'top\\s+pick', 'favorite',
    'best\\s+(?:bait|gel|product|option|choice)',
    // efficacy claims. 'works' is EFFICACY-QUALIFIED (round-10, Codex P2):
    // bare "How Sentricon works in Southwest Florida" / "Sentricon works by
    // intercepting foragers" is the product-as-TOPIC informational copy the
    // carve-out above explicitly allows (and evaluate() scans title/meta, so
    // an unqualified 'works' blocked legitimate topic pages before a PR ever
    // opened). It only counts as a claim with efficacy/comparative/guarantee
    // wording ("works better/best/guaranteed/wonders/every time") or an
    // endorsing intensifier before it ("really/actually works").
    'works?\\s+(?:best|better|faster|great|wonders|guaranteed|perfectly|flawlessly|reliably|so\\s+well|every\\s+time|like\\s+a\\s+charm|instantly|overnight|on\\s+contact)',
    '(?:really|actually|truly|always|just|simply)\\s+works?\\b',
    'kills?\\b', 'knocks?\\s+(?:out|down)', 'wipes?\\s+out', 'eliminates?', 'eradicates?', 'outperforms?',
    'is\\s+(?:the\\s+)?(?:best|most\\s+effective|effective|strongest|stronger)',
    // passive usage — present AND past tense
    '(?:is|are|was|were|gets?|got)\\s+(?:applied|used|placed|sprayed|injected|installed|put\\s+(?:down|out))',
  ].join('|');
  const brandInRecommendation = new RegExp(`\\b(?:${PRODUCT_CONTEXT_VERBS_SRC}|rel(?:y|ies|ying)\\s+on)\\b[^.!?\\n]{0,120}\\b(?:${brandAlt})\\b|\\b(?:${brandAlt})\\b[^.!?\\n]{0,120}\\b(?:${POST_BRAND_CLAIM_SRC})`, 'i');
  const brandMatch = s.match(brandInRecommendation);
  if (brandMatch) {
    return finding('P1', 'PRODUCT_CLAIM', `Recommends the professional product in "${brandMatch[0].trim().slice(0, 120)}" — unsupported by the facts bank. Name the product class generically and defer specifics to the label; product names are only legal as an informational topic, never as a usage/efficacy claim.`);
  }
  // Ambiguous brand words only count when adjacent to a product noun
  // ("Phantom aerosol", "Premise granules") — bare "in tandem"/"phantom ants"
  // is ordinary prose.
  const ambiguousAlt = AMBIGUOUS_PRODUCT_TERMS.map(escapeRegExp).join('|');
  const ambiguousProduct = new RegExp(`\\b(?:${ambiguousAlt})\\s+${PRODUCT_NOUN_SRC}\\b`, 'i');
  const ambiguousMatch = s.match(ambiguousProduct);
  if (ambiguousMatch) {
    return finding('P1', 'PRODUCT_CLAIM', `Names the professional product "${ambiguousMatch[0].trim()}" — unsupported by the facts bank. Name the product class generically instead.`);
  }
  for (const re of INVENTORY_CLAIM_RES) {
    const m = s.match(re);
    if (m) {
      return finding('P1', 'PRODUCT_CLAIM', `Inventory claim "${m[0]}" asserts what Waves technicians carry/use — unverifiable from the facts bank and goes stale. Remove the claim; describe what a licensed professional would do instead.`);
    }
  }
  return null;
}

// ── Prevention / elimination promises (P1 PREVENTION_PROMISE) ─────────────
// The facts bank prohibits guaranteed-extermination / 100%-elimination
// claims, and drafts keep emitting softer variants ("prevents next month's
// trail", "keeps them from coming back") that Codex then flags round after
// round. The documented offer is reduced recurrence + free re-treatment —
// never prevention. Patterns are pest-anchored to avoid the bare-'never'
// false-positive class that got the old signal removed (PR #2776).
const PEST_OBJ_SRC = "(?:ants?|pests?|bugs?|roaches|cockroaches|termites?|rodents?|mice|rats?|mosquito(?:es)?|spiders?|fleas?|ticks?|infestations?|colon(?:y|ies)|trails?|them|they)";
// Round-8 (Codex P1): the filler words between a service subject and the
// promise verb must never absorb a negation that governs the verb —
// "This treatment does not eliminate ants" / "won't eliminate ants" are
// exactly the honest disclaimers this gate exists to ENCOURAGE. Every
// filler word is lookahead-guarded against these forms; two-word
// negations resolve too ("does not" = allowed "does" + blocked "not", so
// the verb position lands on "not" and the match dies). "not" heading a
// "not only/just/merely" construction stays allowed because "This
// treatment not only prevents ants…" is an AFFIRMATIVE claim.
const NEGATION_WORD_SRC = "(?:not(?!\\s+(?:only|just|merely)\\b)|no|never|won['’]?t|cannot|can['’]?t|don['’]?t|doesn['’]?t|didn['’]?t|isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t|couldn['’]?t|shouldn['’]?t|wouldn['’]?t|mustn['’]?t)";
const NON_NEGATED_FILLER_SRC = `(?:(?!${NEGATION_WORD_SRC}\\b)[\\w'’]+\\s+){0,2}?`;
// Every pattern is pest-anchored — the OBJECT (or the promised state) must be
// a pest term, so "prevents next month's water bill" / "prevents moisture
// buildup" stay legal. Source strings (not RegExp literals) so the finding
// scanner can run each with the global flag and inspect EVERY match — a
// single negated-disclaimer match must not exempt later matches of the same
// pattern.
const PREVENTION_PROMISE_SRCS = [
  // "prevents/keeps/stops <pest> from coming back / returning / getting in"
  `\\b(?:prevents?|keeps?|stops?)\\s+(?:[\\w'’]+\\s+){0,3}?${PEST_OBJ_SRC}\\s+from\\s+(?:coming\\s+back|returning|re-?infest\\w*|ever\\s+\\w+|getting\\s+(?:back\\s+)?in(?:side)?\\b)`,
  // "<pest> won't / will not / will never come back or return"
  `\\b${PEST_OBJ_SRC}\\s+(?:won['’]?t|will\\s+not|will\\s+never|never)\\s+(?:come\\s+back|return|be\\s+back)`,
  // "never see/deal with another <pest>"
  `\\bnever\\s+(?:see|have|deal\\s+with|worry\\s+about)\\s+(?:another\\s+)?${PEST_OBJ_SRC}`,
  // guaranteed / promised elimination or 100% anything
  "\\b(?:guarantees?d?|promises?d?)\\s+(?:[\\w'’]+\\s+){0,3}?(?:eliminat\\w+|exterminat\\w+|eradicat\\w+|pest[-\\s]?free|100\\s?%)",
  "\\b100\\s?%\\s+(?:effective|eliminat\\w+|eradicat\\w+|pest[-\\s]?free|guaranteed?|success)",
  // "eliminates/gets rid of <pest> for good / permanently / forever"
  `\\b(?:eliminates?|gets?\\s+rid\\s+of|removes?|clears?\\s+out)\\s+(?:[\\w'’]+\\s+){0,3}?${PEST_OBJ_SRC}\\s+(?:for\\s+good|permanently|forever|once\\s+and\\s+for\\s+all)`,
  // "prevents next month's/season's <pest>" (the PR #383 shape). Pest object
  // REQUIRED — optional matching blocked "prevents next month's water bill".
  `\\bprevents?\\s+(?:the\\s+)?(?:next|future)\\s+(?:month|year|season|week)[\\w'’]*\\s+(?:[\\w'’]+\\s+){0,2}?${PEST_OBJ_SRC}`,
  // BARE unconditional promises with a service/treatment subject:
  // "This quarterly treatment prevents infestations", "Our treatment
  // eliminates ants in your home", "A professional application eradicates
  // cockroaches". The subject anchor keeps question headings and homeowner
  // how-to framing ("How do I get rid of ants?") legal, and the
  // negation-guarded filler (round 8) keeps directly negated disclaimers
  // ("This treatment does not eliminate ants") legal.
  `\\b(?:treatments?|applications?|services?|programs?|plans?|visits?|products?|this|it)\\s+${NON_NEGATED_FILLER_SRC}(?:prevents?|eliminates?|eradicates?|exterminates?|wipes?\\s+out)\\s+(?:all\\s+|any\\s+|future\\s+|the\\s+|your\\s+)?${PEST_OBJ_SRC}`,
  // Qualifier promises with no subject needed: "prevents future infestations",
  // "prevents all ants" — incl. comparison-table row labels.
  `\\bprevents?\\s+(?:all|any|every|future)\\s+${PEST_OBJ_SRC}`,
  // "keeps your home/kitchen/yard pest-free" as an unconditional state
  "\\bkeeps?\\s+(?:your\\s+)?(?:home|house|kitchen|yard|lawn|property)\\s+(?:pest|ant|roach|termite|rodent|bug)[-\\s]?free\\b",
];
const PREVENTION_PROMISE_RES = PREVENTION_PROMISE_SRCS.map((src) => new RegExp(src, 'i'));

// Honest-disclaimer context: "no honest company will promise you'll never
// see another ant" is the phrasing we WANT — a match preceded by a negated
// promise is a disclaimer, not a claim.
// Apostrophes match BOTH straight and typographic forms — generated copy
// routinely ships curly quotes (the pest-practices matcher was burned by
// exactly this).
const NEGATED_PROMISE_CONTEXT_RE = /(?:no\s+(?:honest\s+)?(?:company|one|body|pro)|won['’]?t|will\s+not|cannot|can['’]?t|nobody\s+can|don['’]?t|do\s+not|doesn['’]?t|does\s+not|never)\s+(?:[\w'’]+\s+){0,3}?(?:promise|guarantee|tell\s+you)/i;

// Round-8 (Codex P1): a negation IMMEDIATELY before the matched claim
// directly negates its promise verb — "…doesn't stop ants from coming
// back", "cannot prevent every ant", "no guaranteed elimination" are
// disclaimers, not promises. The verb-anchored patterns start AT the verb,
// so a governing negation sits just before the match start; the
// subject-anchored pattern is covered by NON_NEGATED_FILLER_SRC instead
// (there the negation sits INSIDE the match). Anchored to the match start
// so "not only prevents ants…" (affirmative) and "Nothing stops ants like
// us" (hype, "Nothing" deliberately absent) still flag.
const DIRECT_NEGATION_BEFORE_RE = /(?:\bnot|\bnever|\bno|\bcannot|\bwon['’]?t|\bcan['’]?t|\bdon['’]?t|\bdoesn['’]?t|\bdidn['’]?t|\bisn['’]?t|\baren['’]?t|\bwasn['’]?t|\bweren['’]?t|\bcouldn['’]?t|\bwouldn['’]?t|\bshouldn['’]?t|\bmustn['’]?t)\s+$/i;

// Round-9 (Codex P2): subject-level negation — "No service prevents all
// ants", "No treatment eliminates ants forever" — is the same honest-
// disclaimer class: a negated SUBJECT ("no" + up to three subject words)
// governing a verb-anchored match that starts right at the promise verb.
// The word chain must be CONTIGUOUS, so punctuation breaks government
// ("With no contract, our treatment eliminates ants for good" still
// flags), "no matter …" is excluded ("No matter what our treatment
// prevents…" is a promise), and "Nothing stops ants like us" promotional
// inversions stay flaggable ("Nothing" is deliberately not "no <subject>").
const NEGATED_SUBJECT_BEFORE_RE = /\bno\s+(?!matter\b)(?:[\w'’]+\s+){1,3}$/i;

// Round-10 (Codex P2): educational question/how-to framing makes prevention
// the TOPIC, not a promise — "How to prevent ants from coming back",
// "Can pest control prevent ants from coming back?" are exactly the
// search-intent titles the writer is supposed to produce. Two narrow
// shapes, and BOTH additionally require the matched verb to be BARE
// (uninflected): infinitives and fronted auxiliaries govern a bare verb,
// while embedded declarative promises stay inflected ("Did you know our
// treatment prevents ants…" keeps flagging) or carry a long subject.
//  - how-to / advice-noun infinitives: "how to (…) prevent", "steps to
//    keep", "ways to stop", plus a sentence-INITIAL bare "To prevent …".
//    Mid-sentence infinitives get NO exemption — "designed/guaranteed to
//    prevent ants from coming back" are capability promises and still flag.
//  - fronted-question inversion: optional wh-word + auxiliary + a SHORT
//    subject (1-3 words) directly before the verb — "Can pest control
//    prevent…", "Will a quarterly treatment stop…". Affirmative subjects
//    never match (no fronted auxiliary), so "Our service prevents…" /
//    "We prevent…" keep flagging, and "Nothing stops ants…" hype is
//    untouched (no auxiliary at all).
const HOWTO_INFINITIVE_BEFORE_RE = /(?:\bhow\s+to|\b(?:ways?|steps?|tips?|tricks?|methods?|habits?|strategies)\s+to)\s+(?:[\w'’]+\s+){0,2}$|^[^\w]*to\s+$/i;
const QUESTION_INVERSION_BEFORE_RE = /^[^\w]*(?:(?:how|what|why|where|when|who)\s+)?(?:can|could|will|would|do|does|did|should|shall|may|might)\s+(?:[\w'’]+\s+){1,3}$/i;
// The bare (uninflected) leading verbs of the verb-anchored promise
// patterns — the only forms an infinitive or fronted auxiliary can govern.
// Inflected matches ("prevents", "keeps", "gets rid of") never qualify:
// \b fails inside the trailing "s".
const BARE_LEADING_VERB_RE = /^(?:prevent|keep|stop|eliminate|eradicate|exterminate|remove|clear|get|wipe)\b/i;

function preventionPromiseFinding(text) {
  const s = String(text || '');
  for (const src of PREVENTION_PROMISE_SRCS) {
    // Global scan: every match is judged individually. A negated-disclaimer
    // FIRST match must not exempt a genuine promise later in the same text
    // ("No honest company will promise you'll never see another ant. Our
    // service means you will never see another ant." — the second flags).
    const re = new RegExp(src, 'gi');
    let m;
    while ((m = re.exec(s)) !== null) {
      // The negation must GOVERN the matched claim: same sentence AND no
      // clause boundary between the negated "promise/guarantee" verb and the
      // match. A disclaimer must shield neither the next sentence ("… can
      // promise permanent prevention. Our treatment eliminates ants.") nor a
      // coordinated clause in the same sentence ("… you'll never see another
      // ant, but our service eliminates ants.").
      const before = s.slice(Math.max(0, m.index - 80), m.index);
      const sentenceBreak = Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf('\n'));
      const sameSentence = sentenceBreak >= 0 ? before.slice(sentenceBreak + 1) : before;
      // Directly negated claim ("will not prevent ants from returning",
      // "cannot prevent every ant" — round 8) or negated-subject disclaimer
      // ("No service prevents all ants" — round 9): exempt.
      if (DIRECT_NEGATION_BEFORE_RE.test(sameSentence) || NEGATED_SUBJECT_BEFORE_RE.test(sameSentence)) {
        if (m.index === re.lastIndex) re.lastIndex += 1; // zero-width safety
        continue;
      }
      // Question / how-to framing (round 10): only when the governing
      // context sits in the same sentence AND the matched verb is bare —
      // see the RE definitions above for the shapes and their limits.
      if ((HOWTO_INFINITIVE_BEFORE_RE.test(sameSentence) || QUESTION_INVERSION_BEFORE_RE.test(sameSentence)) && BARE_LEADING_VERB_RE.test(m[0])) {
        if (m.index === re.lastIndex) re.lastIndex += 1; // zero-width safety
        continue;
      }
      const negation = NEGATED_PROMISE_CONTEXT_RE.exec(sameSentence);
      if (negation) {
        const between = sameSentence.slice(negation.index + negation[0].length);
        const clauseBreak = /[;:—–]|,\s*(?:but|and|yet|so|however|while)\b|\b(?:but|however)\b/i.test(between);
        if (!clauseBreak) {
          if (m.index === re.lastIndex) re.lastIndex += 1; // zero-width safety
          continue;
        }
      }
      return finding('P1', 'PREVENTION_PROMISE', `Prevention/elimination promise "${m[0].trim()}" — the facts bank prohibits guaranteed-outcome claims. Describe reduced recurrence and the free re-treatment (callback) guarantee instead.`);
    }
  }
  return null;
}

// ── Re-entry / safety compliance language (P0 REENTRY_SAFETY_CLAIM) ────────
// Compliance hard rule (AGENTS.md "Compliance language on any customer
// surface"): no pesticide is ever "safe" (incl. pet-safe/family-safe
// compounds); "EPA-registered"/"EPA-exempt" is the REQUIRED wording and
// "EPA-approved" is banned; never a fixed re-entry/drying minute figure.
// The sanctioned meta token — required by the 2026-07-29 contract in
// non-blog meta descriptions; renders via the domains pipeline, never MDX.
// evaluate() scrubs it from META fields before any scan (body unscrubbed).
const SANCTIONED_META_TOKEN_RE = /\{\{\s*cityPhone\s*\}\}/g;

// The APPROVED idiom is CONDITIONAL: "safe once dry" + technician confirms
// timing — so a "safe" match governed by a once/when/after-dry condition in
// the same sentence stays legal, as do negated disclaimers ("no product is
// completely safe…"), via the prevention section's negation guards.
// A "figure" is a digit, a range (hyphen/en-dash or worded: "30 to 60",
// "between 30 and 60", "one to two"), ANY spelled number with its unit, or
// a fractional/article form ("half an hour", "an hour").
const REENTRY_RANGE_CONNECTOR_SRC = "(?:\\s*[-–—]\\s*|\\s+(?:to|or|and)\\s+)";
// Full spelled-number grammar 1–99 (Codex PR r2: "six hours" and "twelve
// minutes" are figures too, not just the round values).
const REENTRY_SPELLED_TENS_SRC = "(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\\s](?:one|two|three|four|five|six|seven|eight|nine))?|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|ten|one|two|three|four|five|six|seven|eight|nine)";
// Hundreds and their compounds are figures too (Codex PR r13: "one
// hundred minutes", "one hundred and twenty minutes").
const REENTRY_SPELLED_NUM_SRC = `(?:(?:one|two|three|four|five|six|seven|eight|nine|a)\\s+hundred(?:\\s+(?:and\\s+)?${REENTRY_SPELLED_TENS_SRC})?|${REENTRY_SPELLED_TENS_SRC})`;
// Digits include decimals ("1.5 hours"); spelled numbers include the
// "two and a half" compound form. BOTH range endpoints use the full
// spelled-number grammar (Codex PR r5): "twenty-one to twenty-four hours"
// is a figure — a single-word endpoint would drop the compound half.
// Seconds/days/weeks are figures too (Codex PR r8 audit): "do not
// re-enter for 90 seconds", "keep pets off for one day".
// Fractional hours are figures in every wording (codex PR #5187 r11): "a
// quarter hour", "a quarter-hour", "three quarters of an hour".
const REENTRY_DURATION_SRC = `(?:(?:\\d+(?:\\.\\d+)?(?:${REENTRY_RANGE_CONNECTOR_SRC}\\d+(?:\\.\\d+)?)?|${REENTRY_SPELLED_NUM_SRC}(?:\\s+and\\s+a\\s+half)?(?:${REENTRY_RANGE_CONNECTOR_SRC}(?:${REENTRY_SPELLED_NUM_SRC}(?:\\s+and\\s+a\\s+half)?|\\w+))?)\\s*(?:minutes?|mins?|hours?|hrs?|seconds?|secs?|days?|weeks?)|half\\s+an?\\s+hour|an?\\s+hour(?:\\s+and\\s+a\\s+half)?|a\\s+half[-\\s]hour|(?:(?:a|one)\\s+)?quarter(?:-|\\s+of\\s+an?\\s+|\\s+)hour|three[-\\s]quarters\\s+of\\s+an\\s+hour|a\\s+(?:day|week)\\b)`;
// Copular/modal predicate grammar shared by the safety-subject patterns
// (Codex PR r8 audit): "will be safe", "becomes safe", "should be safe"
// are the same unconditional claim as "is safe". Bounded NON-NEGATING
// adverbs may sit between the modal and the linking verb (Codex PR r9:
// "will eventually be safe") — negation stays outside so "will not be
// safe" remains a disclaimer.
const REENTRY_LINKING_VERB_SRC = `(?:is|are|was|were|remains?|remained|stays?|stayed|becomes?|became|appears?|appeared|seems?|seemed|looks?|looked|(?:will|can|could|should|would|may|might|must)\\s+(?:(?!${NEGATION_WORD_SRC}\\b)\\w+\\s+){0,2}?(?:be|remain|stay|become|appear|seem|look))`;
// Bounded qualifiers accepted wherever a duration is parsed (Codex PR
// r9): "in just 30 minutes", "wait only 30 minutes".
// EXACTNESS qualifiers count too (Codex PR r21): "dries in exactly 30
// minutes" is a fixed figure by definition — arguably the most fixed form
// of one — so they belong in the same shared grammar as the hedges.
const REENTRY_QUALIFIER_SRC = "(?:(?:about|around|roughly|approximately|between|just|only|exactly|precisely|a\\s+full|at\\s+least|up\\s+to|under|over|less\\s+than|more\\s+than|no\\s+more\\s+than|fewer\\s+than|as\\s+little\\s+as)\\s+){0,2}?";
// A duration may be closed by a bare relative adverb instead of a
// preposition that takes an object (Codex PR r17: "you may re-enter the
// treated area 30 minutes later"). Same fixed figure, nothing after it.
const REENTRY_AFTER_TAIL_SRC = "(?:afterwards?|after|following|later)";
// The contracted copula is PREDICATIVE-only (Codex PR r22). "The treatment's
// safe." is the same unconditional claim as "is safe", but `'s` is ambiguous
// with the possessive, so the adjective must close a clause or take a
// predicative complement. This keeps "the treatment's safe handling
// instructions" — a possessive NOUN phrase, not a claim — out of the code.
const REENTRY_PREDICATIVE_TAIL_SRC = "(?=\\s*(?:[.,;:!?)\\]\"”]|$)|\\s+(?:for|to|around|near|with|when|once|after|because|since|so|but|yet|if|unless|while)\\b)";
// Drying-duration forms with no intrinsic re-entry word require PESTICIDE
// context in the sentence (Codex PR r5): "Paint drying takes 30 minutes"
// and "the caulk needs 30 minutes to dry" are home-maintenance advice —
// the policy bans drying figures about TREATMENTS. Entries flagged
// needsTreatmentContext are skipped when the sentence lacks this context;
// needsTreatmentAntecedent entries (pronoun subjects) instead require it
// in the bounded PRECEDING window.
const REENTRY_TREATMENT_CONTEXT_RE = /\b(?:treat(?:ed|ments?|ing)?|pre-?treat\w*|applications?|appl(?:y|ies|ied|ying)|products?|pesticides?|insecticides?|herbicides?|sprays?|sprayed|spraying|granules?|granular|baits?|chemicals?|solutions?|formulas?|pest[-\s]?control|lawn\s+care|mosquito\s+control)\b/i;
const REENTRY_SAFETY_SRCS = [
  // "safe to re-enter / return / go back inside", "re-entry is safe",
  // "safe for kids and pets to return"
  "\\bsafe\\s+(?:for\\s+(?:kids?|children|pets?|dogs?|cats?|famil(?:y|ies))\\s+(?:and\\s+(?:kids?|children|pets?|dogs?|cats?)\\s+)?)?to\\s+(?:re-?enter|return|go\\s+back|come\\s+back|walk\\s+on|play\\s+on|be\\s+(?:in|on|inside|around))\\b",
  // Adverbial form: "you can safely re-enter/return/walk" — same claim,
  // same conditional-idiom exemption path (contains "safe").
  "\\bsafely\\s+(?:re-?enter\\w*|return\\w*|go\\s+back|walk\\w*|play\\w*|be\\s+(?:in|on|inside|around))\\b",
  // Verb-then-adverb order (Codex PR r12 audit): "the pesticide can be
  // used safely around pets" is the same unconditional claim — and the
  // inverse adverb order too (Codex PR r13 audit: "can safely be
  // applied around pets").
  "\\b(?:used?|apply(?:ing)?|applied|applies|spray(?:ed|ing|s)?)\\s+safely\\b",
  "\\bsafely\\s+be\\s+(?:used|applied|sprayed)\\b",
  "\\bre-?entry\\s+(?:is|becomes?|will\\s+be)\\s+(?:completely\\s+|totally\\s+|perfectly\\s+)?(?:safe|harmless|risk[-\\s]?free)\\b",
  "\\bsafe\\s+(?:for\\s+)?re-?entry\\b",
  // "the treatment/product/pesticide/lawn is safe (for kids/pets/around …)"
  // — any non-negating qualifier(s) before "safe" ("completely safe",
  // "environmentally safe", "perfectly pet safe") count as the same claim;
  // the qualifier gap is negation-guarded so "is not safe" stays a
  // disclaimer handled by the polarity guards.
  // Service-noun subjects are the same claim (Codex PR r5 audit): "our
  // pest control is safe for pets", "our pest-control program is safe".
  // "safe FROM <hazard>" is protection-from-harm phrasing, never the
  // pesticide-safety claim (Codex PR r6: "the home is safe from termite
  // damage after repairs" is legal educational copy).
  // A bounded parenthetical may separate the subject from its predicate
  // (Codex PR r11: "The pesticide, when used as directed, is safe" is
  // label-style wording of the same claim).
  `\\b(?:treated\\s+)?(?:treatments?|products?|pesticides?|insecticides?|herbicides?|sprays?|applications?|granules?|baits?|chemicals?|materials?|solutions?|lawns?|yards?|areas?|surfaces?|rooms?|turf|grass|homes?|houses?|pest[-\\s]?control|lawn\\s+care|mosquito\\s+control)(?:,\\s*[^,.!?\\n]{0,40},)?\\s+(?:\\w+\\s+){0,2}?${REENTRY_LINKING_VERB_SRC}\\s+(?:(?!${NEGATION_WORD_SRC}\\b)[\\w-]+\\s+){0,2}?(?:safe|harmless|risk[-\\s]?free)\\b(?!\\s+from\\b)`,
  // CONTRACTED copula (Codex PR r22): "The treatment's safe." is the copular
  // claim above with `is` contracted — generated copy could bypass the whole
  // predicate by dropping two characters. Straight and curly apostrophes.
  // The predicative tail is what separates this from the possessive reading;
  // negation stays outside via the same filler guard.
  `\\b(?:treated\\s+)?(?:treatments?|products?|pesticides?|insecticides?|herbicides?|sprays?|applications?|granules?|baits?|chemicals?|materials?|solutions?|lawns?|yards?|areas?|surfaces?|rooms?|turf|grass|homes?|houses?|pest[-\\s]?control|lawn\\s+care|mosquito\\s+control)['’]s\\s+(?:(?!${NEGATION_WORD_SRC}\\b)[\\w-]+\\s+){0,2}?(?:safe|harmless|risk[-\\s]?free)\\b(?!\\s+from\\b)${REENTRY_PREDICATIVE_TAIL_SRC}`,
  // Abstract service nouns (service/program/plan) only count as pesticide
  // subjects with treatment context in the sentence (Codex PR r6: "your
  // service plan is safe from price increases" is not a pesticide claim;
  // "our pest-control program is safe" stays caught by the direct
  // subjects above).
  { src: `\\b(?:services?|programs?|plans?)(?:,\\s*[^,.!?\\n]{0,40},)?\\s+(?:\\w+\\s+){0,2}?${REENTRY_LINKING_VERB_SRC}\\s+(?:(?!${NEGATION_WORD_SRC}\\b)[\\w-]+\\s+){0,2}?(?:safe|harmless|risk[-\\s]?free)\\b(?!\\s+from\\b)`, needsTreatmentContext: true },
  // Hazard-negation predicates are the same unconditional claim (Codex
  // PR r14): "poses no risk to pets", "is without risk to your family" —
  // like harmless/risk-free these never earn the conditional idiom.
  `\\b(?:treated\\s+)?(?:treatments?|products?|pesticides?|insecticides?|herbicides?|sprays?|applications?|granules?|baits?|chemicals?|materials?|solutions?|pest[-\\s]?control|lawn\\s+care|mosquito\\s+control)\\b[^.!?\\n]{0,30}?\\b(?:poses?|presents?|carries|creates?)\\s+(?:(?:absolutely|virtually|essentially|practically|basically|truly|really|almost|nearly)\\s+)?(?:no|zero)\\s+(?:risks?|threats?|dangers?|hazards?)\\b`,
  `\\b(?:treated\\s+)?(?:treatments?|products?|pesticides?|insecticides?|herbicides?|sprays?|applications?|granules?|baits?|chemicals?|materials?|solutions?|pest[-\\s]?control|lawn\\s+care|mosquito\\s+control)\\b[^.!?\\n]{0,20}?\\b(?:is|are|remains?)\\s+without\\s+(?:risks?|dangers?)\\b`,
  // Pronoun subjects with a treatment ANTECEDENT (Codex PR r5): "We apply
  // a granular treatment. It is safe once dry." is the same claim with the
  // noun one sentence back. Only it/they — never that/this, which appear as
  // relative pronouns in legal copy ("plants that are safe for
  // pollinators"). "safe to say/assume/bet" idioms are not safety claims.
  { src: `\\b(?:it|they)\\s+${REENTRY_LINKING_VERB_SRC}\\s+(?:(?!${NEGATION_WORD_SRC}\\b)[\\w-]+\\s+){0,2}?(?:safe\\b(?!\\s+to\\s+(?:say|assume|bet|call))|harmless|risk[-\\s]?free)\\b(?!\\s+from\\b)`, needsTreatmentAntecedent: true },
  // "safe for/around kids, pets, pollinators…" — PESTICIDE context
  // required (Codex PR r2): "the repaired screen is safe for pets" and
  // "plants that are safe for pollinators" are legal educational copy; the
  // rule bans safety claims about TREATMENTS. Context may precede the
  // claim, or follow it as an application/drying clause.
  "\\b(?:treatments?|products?|pesticides?|insecticides?|herbicides?|sprays?|applications?|granules?|baits?|chemicals?|solutions?|formulas?|treated)\\b[^.!?\\n]{0,60}?\\bsafe\\s+(?:for|around)\\s+(?:your\\s+)?(?:kids?|children|pets?|dogs?|cats?|famil(?:y|ies)|pollinators?|bees?|wildlife)\\b",
  "\\bsafe\\s+(?:for|around)\\s+(?:your\\s+)?(?:kids?|children|pets?|dogs?|cats?|famil(?:y|ies)|pollinators?|bees?|wildlife)\\b[^.!?\\n]{0,60}?\\b(?:once|after|when|while)\\b[^.!?\\n]{0,30}?\\b(?:treat\\w+|appl\\w+|spray\\w+|water\\w+\\s+in|dr(?:y|ies|ied))",
  // PERFECT/PASSIVE evidentiary predicates (Codex PR r21): "has been proven
  // safe", "has been shown to be safe", "has proven safe" are unconditional
  // claims dressed as findings — and worse than the plain copula, since they
  // assert external validation. Treatment subject required, same as the
  // copular branch; negation stays outside via the polarity guards.
  `\\b(?:treated\\s+)?(?:treatments?|products?|pesticides?|insecticides?|herbicides?|sprays?|applications?|granules?|baits?|chemicals?|materials?|solutions?|pest[-\\s]?control|lawn\\s+care|mosquito\\s+control)\\b[^.!?\\n]{0,30}?\\b(?:has|have|had|is|are|was|were|been)\\b[^.!?\\n]{0,20}?\\b(?:proven|proved|shown|demonstrated|found|tested|verified|confirmed)\\b(?:\\s+to\\s+be)?\\s+(?:(?!${NEGATION_WORD_SRC}\\b)[\\w-]+\\s+){0,2}?(?:safe|harmless|risk[-\\s]?free)\\b(?!\\s+from\\b)`,
  // "pet-safe" / "child-safe" / "kid-safe" / "family-safe" compounds
  "\\b(?:pet|child|kid|family)[-\\s]safe\\b",
  // Adjective-before-product forms: "safe pesticides", "our safe treatment
  // options" — the unconditional claim in attributive position.
  "\\bsafe\\s+(?:pesticides?|insecticides?|herbicides?|products?|treatments?|sprays?|applications?|chemicals?|materials?|solutions?|options?|granules?|baits?|formulas?|pest[-\\s]?control|lawn\\s+care|mosquito\\s+control)\\b",
  // ONLY EPA *approval* claims are banned — "EPA-registered"/"EPA-exempt"
  // is the wording AGENTS.md requires. All word orders count (Codex PR r1):
  // hyphenated, passive ("approved by the EPA"), active ("the EPA has
  // approved"), and noun form ("carries EPA approval").
  "\\bEPA[-\\s]?approved\\b",
  // Bounded qualification between the verb and the agency (Codex PR r6):
  // "approved for residential use by (the) EPA". The gap refuses
  // denial/negation words (Codex PR r7): "approval was denied by the EPA"
  // is accurate negated copy, not an approval claim.
  "\\bapprov\\w+\\b(?:(?!\\b(?:denied|denies|deny|refused|refuses|rejected|rejects|revoked|revokes|withdrawn|withdrew|withheld|not|never)\\b)[^.!?\\n]){0,40}?\\bby\\s+(?:the\\s+)?EPA\\b",
  // approv\w+ also matches the bare noun ("EPA approval …"), so this
  // matcher carries the same postpositive-denial guard (Codex PR r8).
  "\\b(?:the\\s+)?EPA\\s+(?:has\\s+|have\\s+|had\\s+)?(?:approv\\w+|grant\\w+\\s+(?:its\\s+)?approval)\\b(?!(?:[^.!?\\n]){0,30}?\\b(?:not|never|denied|denies|refused|rejected|revoked|revokes|withdrawn|withdrew|withheld|isn['’]?t|wasn['’]?t|aren['’]?t)\\b)",
  // AGENCY-SUBJECT reporting paraphrases (Codex PR r22): "The EPA considers
  // this pesticide approved for residential use", "The EPA says this product
  // is approved for homes". The matcher above requires `approv` immediately
  // after EPA, so a bounded reporting clause in between hid the claim — which
  // still represents a pesticide as EPA-approved, in the voice of the agency
  // itself. The inner gap refuses denial words so "the EPA says approval was
  // denied" stays accurate negated copy, and the postpositive guard matches
  // the sibling branches.
  `\\b(?:the\\s+)?EPA\\s+(?:has\\s+|have\\s+|had\\s+)?(?:considers?|considered|says?|said|states?|stated|reports?|reported|deems?|deemed|finds?|found|confirms?|confirmed|lists?|listed|classif(?:ies|ied)|regards?|regarded|treats?|treated|maintains?|maintained)\\b(?:(?!\\b(?:${NEGATION_WORD_SRC}|denied|denies|deny|refused|refuses|rejected|rejects|revoked|revokes|withdrawn|withdrew|withheld)\\b)[^.!?\\n]){0,40}?\\bapproved\\b(?!(?:[^.!?\\n]){0,30}?\\b(?:not|never|denied|denies|refused|rejected|revoked|revokes|withdrawn|withdrew|withheld|isn['’]?t|wasn['’]?t|aren['’]?t)\\b)`,
  // The noun forms honor POSTPOSITIVE denials too (Codex PR r8): "EPA
  // approval was not granted / was later revoked" is accurate negated
  // copy — the loop's negation guard only looks BEFORE the match.
  "\\bEPA(?:['’]s)?\\s+approvals?\\b(?!(?:[^.!?\\n]){0,30}?\\b(?:not|never|denied|denies|refused|rejected|revoked|revokes|withdrawn|withdrew|withheld|isn['’]?t|wasn['’]?t|aren['’]?t)\\b)",
  // "received/carries approval from the EPA" (Codex PR r6).
  "\\bapprovals?\\s+(?:from|by)\\s+(?:the\\s+)?EPA\\b(?!(?:[^.!?\\n]){0,30}?\\b(?:not|never|denied|denies|refused|rejected|revoked|revokes|withdrawn|withdrew|withheld|isn['’]?t|wasn['’]?t|aren['’]?t)\\b)",
  // Fixed re-entry/drying figures — the approved idiom carries NO number;
  // the technician confirms timing. Ranges (30–60), spelled numbers, and
  // BOTH word orders count: action-then-duration ("re-enter after 30
  // minutes"), duration-then-action ("wait 30 minutes before re-entering",
  // "allow 30 minutes of drying time"), and keep-off forms ("keep pets off
  // the lawn for 30 minutes").
  // "once 30 minutes have passed" is the same fixed figure (Codex PR
  // r12 audit) — `once` joins the preposition set.
  `\\b(?:re-?enter|re-?entry|re-?occup\\w+|return\\w*|walk\\s+on|go\\s+back)\\b[^.!?\\n]{0,40}?\\b(?:in|within|after|once)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`,
  // Preposition-less order with a trailing after/following clause (Codex
  // PR r13 audit): "you can re-enter 30 minutes after treatment", "keep
  // pets outside 30 minutes after treatment" — treatment-context-gated.
  { src: `\\b(?:re-?enter\\w*|re-?entry|re-?occup\\w+|return\\w*|walk\\s+on|go\\s+back|enter\\w*)\\b[^.!?\\n]{0,30}?\\b${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\s+${REENTRY_AFTER_TAIL_SRC}\\b`, needsTreatmentContext: true },
  { src: `\\bkeep\\s+(?:the\\s+|your\\s+)?(?:pets?|kids?|children|dogs?|cats?|everyone|people|famil(?:y|ies))\\b[^.!?\\n]{0,40}?\\b(?:off|out|away|inside|indoors|outdoors|outside)\\b[^.!?\\n]{0,40}?\\b${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\s+${REENTRY_AFTER_TAIL_SRC}\\b`, needsTreatmentContext: true },
  // DURATION-FIRST instructions carrying no leading wait/allow verb (Codex
  // PR r18): "After 30 minutes, you may re-enter the treated room." Same
  // action split as the duration-then-action branches — the intrinsically
  // re-entry actions match bare, the AMBIGUOUS ones keep the
  // treatment-context gate so ordinary timing prose stays legal.
  `\\b(?:after|in|within|once)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b[^.!?\\n]{0,40}?\\b(?:re-?enter\\w*|re-?entry|re-?occup\\w+)\\b`,
  { src: `\\b(?:after|in|within|once)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b[^.!?\\n]{0,40}?\\b(?:enter\\w*|return\\w*|walk\\w*|play\\w*|go\\s+(?:back|inside|into|in)\\b)`, needsTreatmentContext: true },
  // Duration-first DRYING predicates (Codex PR r19): "After 30 minutes, the
  // treatment will be dry." The r18 duration-first branches stopped at entry
  // actions, but a fixed drying figure is the same prohibited claim.
  // Treatment-context-gated like every other bare drying form, so "After 30
  // minutes, the paint will be dry" stays maintenance advice.
  { src: `\\b(?:after|in|within|once)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b[^.!?\\n]{0,40}?\\bdr(?:y|ies|ied)\\b`, needsTreatmentContext: true },
  // COMPLETION-style drying figures (Codex PR r20): the claim is phrased as
  // finishing rather than as a dries-predicate — "will finish drying in 30
  // minutes", "drying will be complete in 30 minutes". Same fixed figure,
  // same treatment-context gate.
  // Completion verbs sit on EITHER side of "drying" (Codex PR r21): r20
  // covered "finish drying"; "will be done drying" / "will complete drying"
  // are the same claim with the verb leading.
  { src: `\\b(?:finish\\w*|complet\\w*|done|through)\\s+dry\\w*\\b[^.!?\\n]{0,20}?\\b(?:in|within|after|by)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`, needsTreatmentContext: true },
  { src: `\\bdry(?:ing)?\\b[^.!?\\n]{0,30}?\\b(?:complete|completed|finished|done)\\b[^.!?\\n]{0,20}?\\b(?:in|within|after|by)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`, needsTreatmentContext: true },
  // A bounded qualifier may sit between the drying verb and the
  // preposition (Codex PR r8: "dries completely within 45 minutes").
  { src: `\\bdr(?:y|ies|ied)\\s+(?:\\w+\\s+){0,2}?(?:in|within|after|for)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`, needsTreatmentContext: true },
  // "avoid the treated area for 30 minutes"
  `\\bavoid\\s+(?:the\\s+)?(?:treated\\s+)?(?:areas?|lawns?|yards?|rooms?|surfaces?)\\b[^.!?\\n]{0,30}?\\b(?:for|until)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`,
  // Duration-then-action: the intrinsically-re-entry tails (re-enter,
  // re-entry, dry) match bare; the AMBIGUOUS tails (return, go back, walk,
  // play) require treated/application context in the same sentence — "wait
  // 30 minutes before returning to check whether ants took the bait" is
  // timing advice, not a re-entry figure (Codex PR r1).
  // The intrinsically-re-entry tails stay bare; the DRY tail needs
  // treatment context (Codex PR r5: "the caulk needs 30 minutes to dry
  // before inspection" is maintenance advice, not a pesticide figure).
  `\\b(?:wait|allow|give\\s+it|requires?|needs?|takes?)\\s+(?:for\\s+)?${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b[^.!?\\n]{0,50}?\\b(?:re-?enter\\w*|re-?entry)`,
  { src: `\\b(?:wait|allow|give\\s+it|requires?|needs?|takes?)\\s+(?:for\\s+)?${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b[^.!?\\n]{0,50}?\\bdry\\w*`, needsTreatmentContext: true },
  `\\b(?:wait|allow|give\\s+it|requires?|needs?|takes?)\\s+(?:for\\s+)?${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b[^.!?\\n]{0,50}?\\b(?:enter\\w*|return\\w*|go(?:ing)?\\s+(?:back|outside|inside|out|indoors|outdoors)|walk\\w*|play\\w*)\\b[^.!?\\n]{0,50}?\\b(?:treated|treatment|application|sprayed|lawn|yard|turf|grass|inside|indoors|home|house)\\b`,
  // Treatment context may PRECEDE the action instead of following it
  // (Codex PR r11 audit: "wait 30 minutes after treatment before going
  // outside") — the NARROW treated/treatment/application/sprayed anchor
  // keeps the r1 bait-timing exemption intact ("returning to check
  // whether ants took the bait" has none of these words).
  `\\b(?:wait|allow|give\\s+it|requires?|needs?|takes?)\\s+(?:for\\s+)?${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b[^.!?\\n]{0,50}?\\b(?:treated|treatment|application|sprayed)\\b[^.!?\\n]{0,50}?\\b(?:enter\\w*|return\\w*|go(?:ing)?\\s+(?:back|outside|inside|out|indoors|outdoors)|walk\\w*|play\\w*|leav\\w+)`,
  // Object-first drying: "allow the spray to dry for 30 minutes" — a
  // TREATMENT noun is required in the clause (Codex PR r4: "allow the caulk
  // to dry" is home-maintenance advice, not a pesticide figure).
  `\\b(?:treatments?|products?|pesticides?|insecticides?|herbicides?|sprays?|applications?|granules?|baits?|chemicals?)\\b[^.!?\\n]{0,40}?\\b(?:to\\s+dry|dry(?:ing)?)\\s+for\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`,
  // Plain ENTER with treatment context anywhere in the sentence — before
  // or after the duration (Codex PR r4, widened PR r6: "you can enter
  // after 30 minutes once treatment is complete"), plus the passive
  // "the room can be entered 30 minutes after treatment" order.
  { src: `\\benter\\w*\\b[^.!?\\n]{0,40}?\\b(?:in|within|after)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`, needsTreatmentContext: true },
  { src: `\\bbe\\s+(?:entered|re-?occupied)\\b[^.!?\\n]{0,20}?${REENTRY_DURATION_SRC}\\b`, needsTreatmentContext: true },
  // Affirmative go-inside/go-into with treatment context (Codex PR r8:
  // "you may go inside after 30 minutes once treatment is complete") —
  // the do-not branch covers the prohibitive forms.
  { src: `\\bgo\\s+(?:back\\s+)?(?:inside|into|in)\\b[^.!?\\n]{0,40}?\\b(?:in|within|after)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`, needsTreatmentContext: true },
  // Articles/possessives before the subject and indoors/outdoors
  // locations count too (Codex PR r11 audit: "keep the family indoors
  // for 30 minutes after treatment"). Keep-off-the-LAWN is intrinsically
  // an application instruction; every other location needs treatment
  // context (Codex PR r12: "keep the family indoors during a
  // thunderstorm" and "keep pets off the couch" are not re-entry).
  `\\bkeep\\s+(?:the\\s+|your\\s+)?(?:pets?|kids?|children|dogs?|cats?|everyone|people|famil(?:y|ies))\\b[^.!?\\n]{0,40}?\\b(?:off|out\\s+of|away\\s+from)\\b[^.!?\\n]{0,30}?\\b(?:lawns?|yards?|turf|grass|gardens?|soil|beds?)\\b[^.!?\\n]{0,40}?\\b(?:for|until)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`,
  { src: `\\bkeep\\s+(?:the\\s+|your\\s+)?(?:pets?|kids?|children|dogs?|cats?|everyone|people|famil(?:y|ies))\\b[^.!?\\n]{0,40}?\\b(?:off|out|away|inside|indoors|outdoors|outside)\\b[^.!?\\n]{0,40}?\\b(?:for|until)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`, needsTreatmentContext: true },
  // "stay off the lawn for 30 minutes", "do not re-enter for 30 minutes"
  // off/out-of/away-from are intrinsically keep-off-the-surface; the
  // inside/outside/outdoors locations need treatment context (Codex PR
  // r10 + r11: "remain outside the treated room" is a re-entry figure,
  // "stay outdoors for 30 minutes each morning to inspect your yard"
  // is activity advice).
  `\\b(?:stay|remain)\\s+(?:off|out\\s+of|away\\s+from)\\b[^.!?\\n]{0,40}?\\b(?:for|until)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`,
  { src: `\\b(?:stay|remain)\\s+(?:inside|outside|outdoors)\\b[^.!?\\n]{0,40}?\\b(?:for|until)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`, needsTreatmentContext: true },
  // Noun-first re-entry figures (Codex PR r11): "the recommended
  // re-entry interval is 30 minutes", "the re-entry period lasts 30
  // minutes".
  // Label/list separators count as the predicate too (Codex PR r16:
  // "Re-entry interval: 30 minutes", "Re-entry time — 30 minutes").
  `\\bre-?(?:entry|occupation)\\s+(?:intervals?|periods?|windows?|times?|waits?)\\s*(?:(?:\\w+\\s+){0,2}?(?:is|are|lasts?|runs?|takes?|equals?)\\s+|[:\\-–—]\\s*)${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`,
  // go-inside/go-into count as the entry action too (Codex PR r7: "Do not
  // go inside the treated home for 30 minutes").
  `\\b(?:do\\s+not|don['’]?t|avoid)\\s+(?:re-?enter\\w*|enter\\w*|return\\w*|walk\\w*|play\\w*|go\\s+(?:back|inside|into|in)\\b)[^.!?\\n]{0,30}?\\b(?:for|until|after)\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`,
  // "needs 30 minutes to dry", "30 minutes of drying" — treatment context
  // required (Codex PR r5).
  { src: `\\b${REENTRY_DURATION_SRC}\\s+(?:to\\s+dry|of\\s+drying)\\b`, needsTreatmentContext: true },
  // Noun-first drying figures: "drying takes 30 minutes", "the drying time
  // is 30 minutes" — treatment context required (Codex PR r5: "Paint
  // drying takes 30 minutes" is maintenance advice). The treatment may sit
  // BETWEEN drying and its verb (Codex PR r6: "Drying the treatment takes
  // 30 minutes"), and "has a drying time of 30 minutes" is the same figure.
  // A LABEL separator carries the figure just as plainly as a verb (Codex PR
  // r22): "Treatment drying time: 30 minutes", "The treatment dry time — 30
  // minutes". Spec sheets and callout blocks write it this way by default,
  // and the re-entry label branch already accepted the punctuation form —
  // only the drying half was verb-gated. Still treatment-context-gated, so
  // "Paint drying time: 30 minutes" stays maintenance advice.
  { src: `\\bdry(?:ing)?(?:\\s+time|\\s+period|\\s+window)?\\b[^.!?\\n]{0,40}?(?:\\b(?:takes?|is|runs?|lasts?)\\s+|\\s*[:\\u2014\\u2013-]\\s*)${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`, needsTreatmentContext: true },
  // "dry time" is the same noun as "drying time" (Codex PR r9: "has a
  // dry time of 30 minutes").
  { src: `\\bdry(?:ing)?\\s+(?:times?|periods?|windows?)\\s+of\\s+${REENTRY_QUALIFIER_SRC}${REENTRY_DURATION_SRC}\\b`, needsTreatmentContext: true },
  // Attributive figures, hyphenated or not: "a 30 minute re-entry
  // interval", "a 45-minute re-entry window" — the re-entry/wait tails are
  // intrinsic; the drying tail needs treatment context (Codex PR r5).
  // The full spelled-number grammar applies attributively too (Codex PR
  // r11 audit: "a twelve-minute dry time").
  `\\b(?:\\d+|${REENTRY_SPELLED_NUM_SRC})[-‑\\s]\\s?(?:minute|min|hour|hr|second|sec|day|week)\\s+(?:re-?entry|wait(?:ing)?)\\b`,
  { src: `\\b(?:\\d+|${REENTRY_SPELLED_NUM_SRC})[-‑\\s]\\s?(?:minute|min|hour|hr|second|sec|day|week)\\s+dry(?:ing)?\\b`, needsTreatmentContext: true },
];
// PERFORMANCE (#4905): reentrySafetyClaimFinding runs synchronously on every
// live voice-call turn and email draft. It used to build a fresh `new
// RegExp(src, 'gi')` — parsing the source string and allocating a new object
// — for each of the ~50 sources above on EVERY call, discarding all ~50
// objects immediately after. That per-call construction is real,
// unavoidable work on top of whatever the match itself costs, repeated on
// every single invocation forever. V8 also runs any regex it hasn't
// executed (yet) in a slow bytecode interpreter before tiering up to fast
// compiled code, and a short battery of ~50 moderately complex patterns
// scanning a string while still in that slow tier is where the worst
// documented latencies (tens of ms up to multiple seconds, content-
// dependent) came from; a one-time warm-up call at server start didn't
// reliably prevent it, since real traffic's constant unrelated regex
// compilation (this file alone builds many other DYNAMIC, content-keyed
// patterns per request) can still leave these specific ~50 patterns cold
// when a live call reaches them. Compiling every pattern ONCE here, at
// module load, and reusing the SAME RegExp objects on every call (resetting
// `lastIndex` per use, exactly like the old per-call `new RegExp` did
// implicitly) removes the repeated construction cost entirely — measured
// at a many-fold lower steady-state per-call cost with no other behavior
// change (same sources, same 'gi' flags, same per-call lastIndex-from-0
// scan). It does not, on its own, guarantee every call is instant — the
// first handful of executions after a process starts (or certain V8-
// internal resets) still pay some interpreter-tier cost either way, which
// is inherent to a plain-JS regex approach and shared by any
// implementation — but it ends the PER-CALL, FOREVER-RECURRING cost this
// function used to pay on every single turn.
const REENTRY_SAFETY_PATTERNS = REENTRY_SAFETY_SRCS.map((entry) => (
  typeof entry === 'string'
    ? { re: new RegExp(entry, 'gi') }
    : { re: new RegExp(entry.src, 'gi'), needsTreatmentContext: entry.needsTreatmentContext, needsTreatmentAntecedent: entry.needsTreatmentAntecedent }
));

// The APPROVED conditional idiom has TWO required parts (AGENTS.md): the
// dry condition ("safe once dry" — condition before or after the claim,
// same sentence) AND the technician-confirms-timing clause, which may sit
// in a neighboring sentence.
// The condition must be an actual DRY-STATE condition: "when wet or dry"
// (a claim of safety in EVERY state) is not a condition at all — the window
// rejects "wet" and the alternation suffix ("dry or wet") likewise.
// `until` is deliberately ABSENT (Codex PR r21): "safe UNTIL dry" claims
// safety during the WET period — the exact inverse of the approved idiom —
// so accepting it handed the exemption to the opposite of the rule. Only
// once/when/after mark safety that BEGINS at the dry state. Negated copy
// ("will not be safe until it dries") is unaffected; it never reaches this
// exemption, the polarity guards handle it.
const DRY_CONDITION_RE = /\b(?:once|when|after)\b(?:(?!\bwet\b)[^.!?\n]){0,40}?\b(?:fully\s+|completely\s+)?dr(?:y|ies|ied)\b(?!\s*(?:or|and)\s+wet\b)/i;
// A COMPETING pre-dry condition disqualifies the exemption (Codex PR r22).
// DRY_CONDITION_RE only refuses "wet" INSIDE its own window, so a wet-state
// claim sitting BEFORE the dry clause slipped past: "safe while wet and once
// dry" and "safe before, during, and after it dries" both assert safety
// during the wet period, which is precisely what the rule exists to forbid.
// The trailing dry clause there is not the idiom's condition — it is one item
// in a list that already includes the banned state, so the sentence claims
// MORE than "safe once dry", not less.
const WET_STATE_CLAIM_RE = /\b(?:while|when|whether|even\s+(?:when|while|if))\s+(?:it(?:['’]s)?\s+)?(?:still\s+)?wet\b|\bwet\s+(?:or|and)\s+dry\b|\bbefore\s+(?:it\s+|they\s+)?(?:dries|drying|dry\b)|\bbefore\s*,|\bbefore\s+and\s+after\b|\bduring\s+(?:the\s+)?drying\b/i;
// The confirmation must CONCERN re-entry timing — "your technician
// confirms the appointment address" is not the idiom's second part, and
// neither is "confirms the appointment TIME" (Codex PR r6): bare
// time/when are scheduling words, so only "timing", explicit
// re-entry/dry/safe objects, or a when-clause that itself concerns
// safety/re-entry count. The confirmation must be AFFIRMATIVE and bound
// to the technician subject (Codex PR r14): "the label confirms the
// timing" has no technician, and "the technician does NOT confirm
// timing" is the opposite of the idiom — the subject→verb and
// verb→object gaps refuse negation, and there is no subjectless
// alternative.
// Refusal/failure/inability framing negates the confirmation too (Codex
// PR r15: "refuses to confirm", "failed to confirm", "unable to confirm").
const TECH_CONFIRMS_NEG_SRC = "(?:not|never|no|doesn['’]?t|don['’]?t|won['’]?t|cannot|can['’]?t|isn['’]?t|wasn['’]?t|refus\\w+|fail\\w+|unable|declin\\w+|neglect\\w+|without)";
// "timing" only counts when it is not APPOINTMENT timing (Codex #3348):
// "the technician will confirm the timing of your next visit" is a
// scheduling promise, not the idiom's second part — the lookahead rejects
// a scheduling object after "timing", while bare "confirms the timing"
// (the idiom's canonical form) and "timing of re-entry" still qualify.
// The gap is TEMPERED on re-entry words (Codex #3348 r2): "timing after
// the application before re-entry" concerns re-entry — an intervening
// re-entry/dry/safe/return word defuses the exclusion. Two exclusion
// branches (Codex #3348 r3+r4):
//   1. A next/upcoming-determined object is ALWAYS appointment timing —
//      trailing drying words cannot re-qualify "the timing of your next
//      visit based on drying conditions".
//   2. Other scheduling objects exclude only when NO drying context
//      follows in the sentence: "confirm the timing after the visit based
//      on drying conditions" is the current treatment visit and passes.
// "timing" binds by ALLOWLIST, not noun blocklist (Codex #3348 r5/r6 —
// blocklisting scheduling nouns was whack-a-mole: "appointment timing",
// then "route timing", "billing timing"...). A compound noun on the left
// only qualifies when it is a determiner, a confirmation verb, or a
// re-entry word; an "of/for" object on the right must bind to re-entry/
// drying context. The two prepositional branches below keep the earlier
// verdicts: next/upcoming objects are ALWAYS appointment timing, other
// scheduling objects defuse only when drying context follows. (Lookbehind
// is server-side only — never ships in client chunks.)
// "entry" alone is allowlisted because the hyphen in "re-entry" makes it
// its own word for the lookbehind's boundary.
const TIMING_LEFT_ALLOW_SRC = "(?:the|a|their|your|its|that|this|exact|precise|right|proper|confirms?|confirmed|verif(?:y|ies|ied)|advises?|advised|on|know|knows|re-?entry|entry|dry(?:ing)?|safety|safe|return)";
const TIMING_GAP_SRC = "(?:(?!\\b(?:re-?ent\\w+|dry\\w*|safe|return\\w*)\\b)[^.!?\\n]){0,30}?";
const TIMING_OBJ_SRC = `(?<!\\b(?!${TIMING_LEFT_ALLOW_SRC}\\b)[a-z][a-z-]*[\\s-])timing`
  // A scheduling noun within a short left window (spanning possessives and
  // up to two modifiers) is appointment timing even when the adjacent word
  // is allowlisted: "the next visit's precise timing" (Codex #3348 r7).
  + "(?<!\\b(?:visit|appointment|arrival|estimate|quote|call|service|application|route|billing)(?:['’]s)?[\\s-](?:[a-z][a-z-]*[\\s-]){0,2}timing)"
  + `(?!\\s+(?:of|for)\\b(?![^.!?\\n]{0,40}?\\b(?:re-?ent\\w+|dry\\w*|safe\\b|return\\w*)\\b))`
  + `(?!${TIMING_GAP_SRC}\\b(?:next|upcoming)\\s+(?:visit|appointment|arrival|application|service)\\b)`
  + `(?!${TIMING_GAP_SRC}\\b(?:visit|appointment|arrival|estimate|quote|call|service|application)\\b(?![^.!?\\n]{0,60}?\\b(?:dry\\w*|re-?ent\\w+|safe\\b|return\\w*)\\b))`;
const TECH_CONFIRMS_RE = new RegExp(
  `\\b(?:technicians?|techs?|applicators?|pros?)\\b(?:(?!\\b${TECH_CONFIRMS_NEG_SRC}\\b)[^.!?\\n]){0,60}?\\b(?:confirms?|confirmed|(?:has|have|had)\\s+confirmed|will\\s+confirm|advises?(?:\\s+on)?|advised|verif(?:y|ies|ied)|lets?\\s+you\\s+know)\\b(?:(?!\\b${TECH_CONFIRMS_NEG_SRC}\\b)[^.!?\\n]){0,30}?\\b(?:${TIMING_OBJ_SRC}|re-?entry|dry\\w*|safe\\b|all[-\\s]clear|when\\s+[^.!?\\n]{0,25}?\\b(?:safe|re-?ent\\w+|dry\\w*|return\\w*|go\\s+back)\\b)`
  + `|\\b(?:technicians?|techs?|applicators?|pros?)\\b(?:(?!\\b${TECH_CONFIRMS_NEG_SRC}\\b)[^.!?\\n]){0,60}?\\bgives?\\s+you\\s+the\\s+all[-\\s]clear\\b`,
  'i',
);

// The two hard-copy classifiers scan RENDERED text (Codex PR r12):
// "We offer **wildlife removal**" and "[wildlife removal](/x/)" carry
// the same prohibited claim once the Markdown delimiters render away.
// MDX expression props nest and span lines (`items={[{ label: "…" }]}`), so
// the tag scanner needs a DEPTH-AWARE brace form (Codex PR r17) — a flat
// `\{[^}]*\}` stops at the first inner `}`, leaving the rest of the tag
// unmatched and its visible strings unscanned. Bounded repetition keeps
// this linear, and the alternation branches are disjoint on their first
// character, so there is no catastrophic backtracking.
const MDX_EXPR_SRC = '\\{(?:[^{}]|\\{(?:[^{}]|\\{[^{}]{0,400}\\}){0,400}\\}){0,2000}\\}';
// JS block comments inside an expression prop are NOT rendered, but the
// shape-agnostic literal scan would happily extract quoted example text out
// of one (Codex PR r20: `items={[/* Don't say "pet-safe" */ …]}`). The later
// comment pass can't help — the tag is already consumed. Stripped with a
// scanner rather than a regex because the delimiters must be honored ONLY
// outside string literals: a `/*` inside a quoted value is rendered copy and
// is copied through verbatim, escapes included.
function stripExpressionComments(s) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      out += ch;
      i += 1;
      while (i < s.length) {
        if (s[i] === '\\') { out += s.slice(i, i + 2); i += 2; continue; }
        out += s[i];
        i += 1;
        if (s[i - 1] === ch) break;
      }
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    // Line comments run to the newline and are equally unrendered (Codex
    // PR r21) — r20 handled only the block form.
    if (ch === '/' && s[i + 1] === '/') {
      i += 2;
      while (i < s.length && s[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const MDX_TAG_RE = new RegExp(
  `<\\/?[a-zA-Z](?:"(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'|${MDX_EXPR_SRC}|[^>"'{\\n])*>`,
  'g',
);

function normalizeHardCopyText(text) {
  return String(text || '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // Reference-style and collapsed/shortcut links render as their
    // anchor text too (Codex PR r16: "[safe][policy]").
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/\[([^\]]*)\]/g, '$1')
    // inline HTML/MDX tags render away too (<em>, <strong>, <b>, <i>…) —
    // but their quoted STRING PROPS are customer-visible copy (Codex PR
    // r13 audit: `<BottomLineBox verdict="…is safe for pets." />`), so
    // the values stay in the scanned text.
    // Quote-aware tag scan (Codex PR r14): a `>` inside a quoted prop
    // must not terminate the tag early or the value's prefix is dropped.
    .replace(MDX_TAG_RE, (rawTag) => {
      // The two tag families differ in what actually RENDERS, so they get
      // different extraction (Codex PR r18).
      //
      // MDX COMPONENTS (capitalized) render their string props as copy, so
      // every literal in one is candidate visible text — scalar attrs,
      // expression strings, and strings nested in array/object props alike
      // (Codex PR r17: `items={[{ label: "Pet-safe treatment" }]}`).
      // Enumerating prop SHAPES kept missing new ones, so this arm stays
      // shape-agnostic; object keys ride along harmlessly since no
      // compliance code matches a bare field name.
      //
      // PLAIN HTML tags are the opposite: `class`, `id`, `data-*` and
      // `href` never reach the reader, so scanning them rejects compliant
      // drafts over a CSS class ("pet-safe-layout"). Only genuinely visible
      // attributes count there.
      const name = /^<\/?\s*([a-zA-Z][\w.-]*)/.exec(rawTag)?.[1] || '';
      const tag = stripExpressionComments(rawTag);
      const vals = [];
      // Escape-aware in EVERY arm: quotes since Codex PR r15
      // (`{'Waves\' treatment…'}`), backticks since r18 — a `\`` inside a
      // template literal must not end extraction and drop the visible tail.
      // Comment DELIMITERS inside an extracted value are neutralized, never
      // the text around them (Codex PR r19): `verdict={"<!-- …pet-safe. -->"}`
      // is a literal string the component RENDERS, so the claim is visible and
      // must survive the comment pass that runs after this one.
      const push = (raw) => vals.push(
        String(raw).replace(/\\(['"`\\])/g, '$1').replace(/<!--|-->|\{\s*\/\*|\*\/\s*\}/g, ' '),
      );
      let m;
      if (/^[A-Z]/.test(name)) {
        const strRe = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
        while ((m = strRe.exec(tag)) !== null) push(m[1] ?? m[2] ?? m[3]);
      } else {
        const visRe = /\b(?:title|alt|aria-label|aria-description|placeholder)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\{\s*"((?:[^"\\]|\\.)*)"\s*\}|\{\s*'((?:[^'\\]|\\.)*)'\s*\}|\{\s*`((?:[^`\\]|\\.)*)`\s*\})/gi;
        while ((m = visRe.exec(tag)) !== null) push(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]);
      }
      return vals.length ? ` ${vals.join(' ')} ` : '';
    })
    // HTML and MDX comments are dropped ENTIRELY by the renderer, so their
    // bodies are never customer-visible (Codex PR r18) — an author's note
    // must not burn a writer retry or park a refresh over text no reader
    // sees. Runs AFTER the tag pass (Codex PR r19): blanking first also ate
    // comment-delimited text inside RENDERED string props. In this order a
    // commented-OUT component is still dropped correctly — its props are
    // extracted in place, between the delimiters, and blanked with them.
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, ' ')
    // HTML character references render as their characters (Codex PR
    // r15: `pet&#45;safe` renders as pet-safe). Decoded AFTER the tag
    // scan — an ENCODED `&lt;em&gt;` renders as literal text in the
    // browser, never as a tag.
    // The terminating semicolon is optional in browsers (Codex PR r16:
    // `pet&#45safe` renders as pet-safe) — like HTML parsing, the
    // maximal digit run is consumed.
    .replace(/&#(\d+);?/g, (m, n) => {
      const cp = parseInt(n, 10);
      return cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
    })
    .replace(/&#x([0-9a-fA-F]+);?/gi, (m, n) => {
      const cp = parseInt(n, 16);
      return cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp|ndash|mdash|hyphen|dash|minus);/g, (m, name) => ({
      amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hyphen: '-', dash: '-', minus: '-',
    }[name] || m))
    // Unicode hyphen/dash variants render as the same compound the ASCII
    // patterns look for (Codex PR r20: `pet‑safe` U+2011, `pet–safe`,
    // `EPA‑approved`, `door‑to‑door`) and survive pasted or model-generated
    // copy routinely. Folded to ASCII `-` AFTER the entity decode, since
    // `&ndash;`/`&mdash;` land here as the literal characters.
    .replace(/[‐-―⁃−﹘﹣－]/g, '-')
    // CommonMark backslash escapes render as the bare punctuation (Codex
    // PR r17: `pet\-safe` and `EPA\-approved` render as the prohibited
    // claims), so unescape before the classifiers tokenize. AFTER the
    // entity decode so an encoded backslash lands here too, and BEFORE
    // the delimiter strip so an escaped `\*` reduces like a bare one.
    .replace(/\\([-!"#$%&'()*+,.\/:;<=>?@[\]^_`{|}~\\])/g, '$1')
    .replace(/(\*\*|__|~~|[*_`])/g, '');
}

// #4905: V8 compiles each pattern above to native code on its first runs in
// a process — once for one-byte text and again for two-byte text (an em
// dash, é, ñ). Across this battery that is about a second (seconds on a busy
// host), and it used to land on the first live voice turn or email draft to
// reach each path. The server runs this once at boot, before it listens. It
// runs every pattern directly: reentrySafetyClaimFinding returns at its first
// claim, so calling it cannot reach the rest. Returns the time spent (ms).
const REENTRY_WARM_TEXTS = ['Warm up line, nothing to see here.', 'Warm up \u2014 nothing to see here, se\u00f1or.'];
function warmReentrySafetyPatterns() {
  const started = Date.now();
  for (let pass = 0; pass < 3; pass += 1) {
    for (const text of REENTRY_WARM_TEXTS) {
      for (const { re } of REENTRY_SAFETY_PATTERNS) {
        re.lastIndex = 0;
        re.test(text);
        re.lastIndex = 0;
      }
      reentrySafetyClaimFinding(text);
    }
  }
  return Date.now() - started;
}

function reentrySafetyClaimFinding(text) {
  const s = normalizeHardCopyText(text);
  for (const entry of REENTRY_SAFETY_PATTERNS) {
    const { re } = entry;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      const before = s.slice(Math.max(0, m.index - 80), m.index);
      const sentenceBreak = Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf('\n'));
      const sameSentence = sentenceBreak >= 0 ? before.slice(sentenceBreak + 1) : before;
      const afterMatch = s.slice(m.index + m[0].length, m.index + m[0].length + 60);
      const afterSameSentence = afterMatch.split(/[.!?\n]/)[0];
      // The dry condition may sit before, inside, or after the matched
      // span (context-anchored patterns can swallow "once the application
      // dries" into the match) — test the FULL sentence.
      const fullSentence = `${sameSentence}${m[0]}${afterSameSentence}`;
      // Drying forms with no intrinsic re-entry word only count as the
      // banned figure in pesticide context (Codex PR r5) — "Paint drying
      // takes 30 minutes" stays legal maintenance advice.
      if (entry.needsTreatmentContext && !REENTRY_TREATMENT_CONTEXT_RE.test(fullSentence)) {
        if (m.index === re.lastIndex) re.lastIndex += 1;
        continue;
      }
      // Pronoun subjects need an unambiguous treatment antecedent in the
      // GOVERNING window — the current sentence plus the one immediately
      // before it, not just any treatment word within 220 chars (Codex PR
      // r5, scoped PR r6): "The pesticide is applied outdoors. The
      // repaired screen prevents entry. It is safe for pets." keeps the
      // screen as the antecedent and stays legal.
      if (entry.needsTreatmentAntecedent) {
        const before220 = s.slice(Math.max(0, m.index - 220), m.index);
        const governing = before220.split(/[.!?\n]/).slice(-2).join(' ');
        if (!REENTRY_TREATMENT_CONTEXT_RE.test(governing)) {
          if (m.index === re.lastIndex) re.lastIndex += 1;
          continue;
        }
      }
      // A DURATION finding is prohibited in EVERY polarity — "Do not
      // re-enter after 30 minutes" IS the banned fixed figure, so the
      // disclaimer exemptions below must not shield it (Codex audit).
      const isDurationFinding = /\b(?:minutes?|mins?|hours?|hrs?|hour|seconds?|secs?|days?|weeks?|day|week)\b/i.test(m[0]);
      // "no product is completely safe", "we never call a treatment safe",
      // "isn't safe to re-enter until dry" — honest disclaimers, keep.
      if (!isDurationFinding
        && (DIRECT_NEGATION_BEFORE_RE.test(sameSentence) || NEGATED_SUBJECT_BEFORE_RE.test(sameSentence))) {
        if (m.index === re.lastIndex) re.lastIndex += 1;
        continue;
      }
      // The approved CONDITIONAL idiom — only for "safe"/"safely" phrasing
      // (a fixed minute figure is banned even when a dry-condition is
      // nearby, and the AGENTS.md idiom is literally "safe once dry" —
      // "harmless"/"risk-free" claims stay blocking even with both idiom
      // parts, Codex PR r5 audit). BOTH parts are required (Codex audit):
      // the dry condition in the same sentence AND the
      // technician-confirms-timing clause, which may sit in a neighboring
      // sentence (±240 chars).
      const isSafeClaim = /safe/i.test(m[0]);
      if (isSafeClaim) {
        const neighborhood = s.slice(Math.max(0, m.index - 240), m.index + m[0].length + 240);
        if (
          DRY_CONDITION_RE.test(fullSentence)
          && !WET_STATE_CLAIM_RE.test(fullSentence)
          && TECH_CONFIRMS_RE.test(neighborhood)
        ) {
          if (m.index === re.lastIndex) re.lastIndex += 1;
          continue;
        }
      }
      return finding('P0', 'REENTRY_SAFETY_CLAIM', `Safety/re-entry compliance violation "${m[0].trim()}" — no pesticide or treated area is ever unconditionally "safe", "EPA-approved" is never used (say EPA-registered/EPA-exempt), and re-entry/drying never carries a fixed minute figure. The approved idiom is CONDITIONAL: "safe once dry" with the technician confirming timing.`);
    }
  }
  return null;
}

// ── Banned service topics (P0 BANNED_TOPIC) ────────────────────────────────
// Waves does NOT offer door-to-door sales, structural fumigation/tenting,
// insulation work, or wildlife/animal trapping. A draft presenting any of
// these as OUR services misrepresents the company. INFORMATIONAL mentions
// stay legal by construction (same idiom as the comparison gate's
// require-lookahead: "severe drywood infestations may call for tent
// fumigation" carries no first-person service anchor). The first-person
// filler is negation-guarded, so the wanted disclaimer ("we do not offer
// fumigation — we refer you to…") stays legal too.
// CORE topics are service-unambiguous in ANY first-person frame.
// INSULATION is deliberately excluded from the broad-verb ownership pattern
// (Codex PR r1): "our technicians handle attic insulation carefully while
// checking for rodent entry points" is accurate INSPECTION copy — insulation
// only flags with installation/sale/service context (the install pattern,
// the possessive-service pattern, and the CTA/sales patterns, which are
// service-context by construction).
// Generic relocation/exclusion/eviction NOUN forms are the same offering
// as trapping/removal (Codex PR r5: "our wildlife relocation service",
// "we offer wildlife exclusion"). "animal control" stays out — it names
// the county agency in legal referral copy ("contact animal control").
// What the policy actually bans is door-to-door SALES, not the phrase (Codex
// PR r22). Bare `door-to-door` in the core alternation swept in legitimate
// operational copy — "door-to-door inspections for condo associations",
// "door-to-door treatments in multi-unit buildings" — which describes how a
// route is walked, not a sales channel. This false positive dates to the
// original W2 commit (6b1765b), not to any later fix. A sales noun is now
// required; the explicit sell/market/canvass and make/run/send/go/knock
// branches below match the topic LITERALLY and are untouched, so "we go door
// to door" and "Waves sends salespeople door to door" still block.
const BANNED_TOPIC_D2D_SALES_NOUN_SRC = "(?:sales?|selling|salespeople|salesperson|salesm(?:a|e)n|reps?|representatives?|canvass\\w*|solicit\\w*|marketing|pitch(?:es|ing)?|knocking|quotes?|deals?|offers?|sign[-\\s]?ups?|contracts?|promotions?)";
const BANNED_TOPIC_CORE_SRC = `(?:structural\\s+)?(?:fumigat\\w+|tent(?:ing)?\\b|wildlife\\s+(?:trapping|removal|control|relocation|exclusion|eviction|extraction|capture)|animal\\s+(?:trapping|removal|relocation|exclusion|eviction|extraction|capture)|(?:raccoons?|squirrels?|opossums?|armadillos?|bats?|snakes?|birds?)\\s+(?:removal|trapping|eviction|exclusion|control|relocation|extraction|capture)|(?:removals?|relocations?|extractions?|trapping|evictions?|exclusions?|captures?)\\s+of\\s+(?:wildlife|animals?|raccoons?|squirrels?|opossums?|armadillos?|bats?|snakes?|birds?)|door[-\\s]?to[-\\s]?door(?=\\s+${BANNED_TOPIC_D2D_SALES_NOUN_SRC}\\b))`;
const BANNED_TOPIC_SRC = `(?:${BANNED_TOPIC_CORE_SRC}|insulation)`;
// The object gap between the service verb and the topic must be
// negation-guarded exactly like the pre-verb filler — otherwise "We do NOT
// offer fumigation" matches through the bare "do" verb with "not offer"
// absorbed by the gap. Hyphens allowed ("whole-structure fumigation").
const BANNED_TOPIC_GAP_SRC = `(?:(?!${NEGATION_WORD_SRC}\\b)[\\w'’-]+\\s+){0,3}?`;
// Ordinary CONTRACTIONS are the same first-person subject (Codex PR r22).
// Every ownership branch anchored on bare `we`, so "We're proud to offer
// structural fumigation" and "We'll remove raccoons from your attic" — the
// most natural way to write a service offer — bypassed all of them. Straight
// and curly apostrophes; `\b` alone would not have helped, since the branches
// require whitespace after the subject and the apostrophe sits there instead.
const BANNED_TOPIC_WE_SRC = "we(?:['’](?:re|ll|ve|d))?";
// Content nouns that make a possessive INFORMATIONAL rather than a
// service claim (Codex PR r5, extended r6): "our guide to wildlife
// removal explains…", "our report on wildlife removal…".
const BANNED_TOPIC_INFO_NOUN_SRC = "(?:guides?|articles?|posts?|pages?|blogs?|overviews?|explainers?|resources?|advice|primers?|faqs?|breakdowns?|comparisons?|information|reports?|research|glossar(?:y|ies)|summar(?:y|ies)|explanations?|reviews?|coverage|discussions?|checklists?|handbooks?|manuals?|playbooks?|worksheets?|walkthroughs?|tutorials?|tips?|pointers?)";
// Action-verb patterns must not absorb a THIRD-PARTY subject in their
// filler (Codex PR r6): "we help specialists remove wildlife" and "we
// have partners trap wildlife" attribute the work to someone else — the
// wanted referral copy, same exemption the possessive branch carries.
const BANNED_TOPIC_ACTION_FILLER_SRC = `(?:(?!${NEGATION_WORD_SRC}\\b|partners?\\b|specialists?\\b|professionals?\\b|contractors?\\b|trappers?\\b|experts?\\b)[\\w'’]+\\s+){0,2}?`;
// Ownership is also expressed through ordinary auxiliary framing (Codex PR
// r17): "we can help you remove raccoons", "our technicians are trained to
// remove wildlife" present the service as ours just as directly as "we
// remove raccoons". Kept as an explicit CLOSED group rather than widening
// the generic filler, so the third-party subject guards in
// BANNED_TOPIC_ACTION_FILLER_SRC still police everything else. Negation
// stays outside it — "we cannot help you remove wildlife" never matches
// the group, and the filler refuses the negation word behind it.
// The leading `are`/`is` is OPTIONAL because a contracted subject absorbs it
// (Codex PR r22): in "We're ready to insulate your attic" the copula is
// already spent on the contraction, so requiring it here would have left the
// contraction fix half-working. The bounded action filler downstream still
// caps how far these can reach, so a bare "ready to" never spans a
// third-party subject.
const BANNED_TOPIC_AUX_FRAMING_SRC = "(?:(?:can|could|will|would|may)\\s+(?:help|assist)\\s+(?:you\\s+)?|(?:helps?|assists?)\\s+(?:you\\s+)?|(?:(?:are|is|get|gets|got)\\s+)?(?:fully\\s+|properly\\s+|specially\\s+)?trained\\s+to\\s+|(?:(?:are|is)\\s+)?(?:able|here|ready|available|equipped|certified|licensed)\\s+to\\s+)?";
// The insulation object gap must not match THROUGH inspection artifacts
// (Codex PR r6): "we can provide photos of attic insulation during the
// inspection" is rodent-inspection copy, not an insulation offering.
// Nor through installable OBJECTS or location prepositions (Codex PR r7):
// "our technicians install traps above attic insulation" installs traps —
// insulation is merely the location.
const BANNED_TOPIC_INSULATION_GAP_SRC = `(?:(?!${NEGATION_WORD_SRC}\\b|${BANNED_TOPIC_INFO_NOUN_SRC}\\b|photos?\\b|pictures?\\b|images?\\b|records?\\b|observations?\\b|documentation\\b|videos?\\b|footage\\b|notes?\\b|evidence\\b|traps?\\b|stations?\\b|monitors?\\b|baits?\\b|barriers?\\b|above\\b|below\\b|under\\b|underneath\\b|beneath\\b|behind\\b|over\\b|near\\b|around\\b|beside\\b|atop\\b|inside\\b|into\\b|onto\\b|within\\b)[\\w'’-]+\\s+){0,3}?`;
// Bounded affirmative passive predicate for the reverse-attribution matcher
// (Codex PR r22). Negation-guarded in the adverb slot so "is not offered by
// Waves" never satisfies it — that sentence is the wanted disclosure.
const BANNED_TOPIC_PASSIVE_PREDICATE_SRC = `(?:\\s+(?:is|are|was|were|(?:can|could|may|will)\\s+be)\\s+(?:(?!${NEGATION_WORD_SRC}\\b)\\w+\\s+){0,1}?(?:offered|provided|performed|handled|delivered|available|scheduled|booked|arranged|completed|done))?`;
const BANNED_TOPIC_SRCS = [
  // "we/Waves/our team|services offer(s)/include(s)/help(s) with … <topic>"
  // — CORE topics only for the BROAD verbs (see BANNED_TOPIC_CORE_SRC).
  // The object gap refuses informational framing nouns too (Codex PR r9):
  // "we provide information about wildlife removal" / "Waves provides a
  // guide to wildlife removal" offer CONTENT about the topic, not the
  // service — the same exemption the possessive branch carries.
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?|services?|programs?|plans?|offerings?)|let\\s+(?:us|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)))\\s+${NON_NEGATED_FILLER_SRC}(?:(?:proud|pleased|happy|excited|glad|ready)\\s+to\\s+)?(?:offers?|provides?|performs?|do(?:es)?\\b|handles?|includes?|specializ\\w+\\s+in|delivers?|helps?\\s+with|assists?\\s+with|takes?\\s+care\\s+of|covers?|conducts?|manag(?:es?|ing)|carr(?:y|ies|ied)\\s+out)\\s+(?:(?!${NEGATION_WORD_SRC}\\b|${BANNED_TOPIC_INFO_NOUN_SRC}\\b|referrals?\\b|partners?\\b|specialists?\\b)[\\w'’-]+\\s+){0,3}?${BANNED_TOPIC_CORE_SRC}\\b(?!\\s+(?:referrals?|partners?|specialists?|${BANNED_TOPIC_INFO_NOUN_SRC}\\b))`,
  // Insulation with SERVICE-UNAMBIGUOUS verbs only.
  // The insulation branch carries the full offering-verb set (Codex PR
  // r11 audit: "we specialize in attic insulation", "we can help with
  // attic insulation") — handle/tackle stay OUT so the r1 inspection
  // exemption ("handle attic insulation carefully") holds.
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?|services?|programs?|plans?|offerings?)|let\\s+(?:us|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)))\\s+${NON_NEGATED_FILLER_SRC}(?:(?:proud|pleased|happy|excited|glad|ready)\\s+to\\s+)?(?:offers?|provides?|sells?|installs?|replaces?|specializ\\w+\\s+in|helps?\\s+with|assists?\\s+with|takes?\\s+care\\s+of|delivers?|conducts?|manag(?:es?|ing)|carr(?:y|ies|ied)\\s+out)\\s+${BANNED_TOPIC_INSULATION_GAP_SRC}insulation\\b`,
  // Work/project phrasing is an unambiguous insulation OFFERING even with
  // the broad verbs the bare-noun branch excludes (Codex PR r6): "we
  // perform attic insulation work" — the trailing work-noun is what
  // separates it from the legal "handle attic insulation carefully"
  // inspection copy.
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)|let\\s+(?:us|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)))\\s+${NON_NEGATED_FILLER_SRC}(?:do(?:es)?\\b|perform\\w*|complet\\w*|handles?|tackles?)\\s+${BANNED_TOPIC_GAP_SRC}insulation\\s+(?:work|projects?|jobs?|installs?|installations?|services?|upgrades?)\\b`,
  // Bare POSSESSIVE ownership — "our fumigation treatment", "our wildlife
  // removal keeps your attic quiet", with or without a service noun (Codex
  // PR r1) and with bounded, negation-guarded modifiers ("our professional
  // wildlife removal", "our humane raccoon removal" — Codex PR r2);
  // referral/partner attributions stay legal.
  // Referral framing is exempt on EITHER side of the topic (Codex PR r3):
  // "our referral for wildlife removal goes to licensed partners" is the
  // wanted language — the modifier gap must not absorb referral nouns.
  // Content nouns are exempt the same way (Codex PR r5): "our guide to
  // wildlife removal" / "our wildlife removal guide" introduce the TOPIC,
  // not an offered service — exactly the informational treatment the
  // policy permits. Company-name possessives count as ownership (Codex
  // PR r5): "Waves' fumigation service" is the same claim as "our
  // fumigation service" — apostrophe REQUIRED so "Waves Pest Control
  // fumigation alternatives" prose stays out of this anchor.
  `\\b(?:our|waves(?:\\s+pest\\s+control)?['’]s?)\\s+(?:(?!${NEGATION_WORD_SRC}\\b|referrals?\\b|partners?\\b|specialists?\\b|${BANNED_TOPIC_INFO_NOUN_SRC}\\b)[\\w-]+\\s+){0,2}?${BANNED_TOPIC_SRC}\\b(?!\\s+(?:referrals?|partners?|specialists?|${BANNED_TOPIC_INFO_NOUN_SRC}\\b))`,
  // Topic-specific ownership verbs: "we install attic insulation", "our
  // technicians trap wildlife", "we remove raccoons", "we sell
  // door-to-door" — ownership expressed through the ACTION verb rather
  // than offer/provide.
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)|let\\s+(?:us|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)))\\s+${NON_NEGATED_FILLER_SRC}installs?\\s+${BANNED_TOPIC_INSULATION_GAP_SRC}insulation\\b`,
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)|let\\s+(?:us|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)))\\s+${BANNED_TOPIC_AUX_FRAMING_SRC}${BANNED_TOPIC_ACTION_FILLER_SRC}(?:traps?|trapping|removes?|relocates?|catch(?:es)?|captur\\w+|evicts?|extracts?|extracting|clears?|clearing|rids?|ridding|eliminat\\w+|eradicat\\w+)\\s+${BANNED_TOPIC_GAP_SRC}(?:wildlife|animals?|raccoons?|squirrels?|opossums?|armadillos?|bats?|snakes?|birds?)\\b`,
  // EXCLUDE also means "omit" (Codex PR r6): only a physical
  // location/entry-point tail makes it the wildlife-exclusion service —
  // "we exclude wildlife examples from this comparison" stays legal.
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)|let\\s+(?:us|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)))\\s+${BANNED_TOPIC_ACTION_FILLER_SRC}exclud(?:es?|ing)\\s+${BANNED_TOPIC_GAP_SRC}(?:wildlife|animals?|raccoons?|squirrels?|opossums?|armadillos?|bats?|snakes?|birds?)\\b[^.!?\\n]{0,30}?\\b(?:from\\b[^.!?\\n]{0,20}?\\b(?:attics?|homes?|houses?|structures?|buildings?|crawl\\s?spaces?|soffits?|roofs?|eaves|walls?|properties|property|gara?ges?|sheds?|yards?|chimneys?|vents?)|entry\\s+points?)\\b`,
  // Get-out paraphrase of wildlife removal: "we get raccoons out of your
  // attic", "our team gets squirrels out" (Codex PR r3).
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)|let\\s+(?:us|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)))\\s+${BANNED_TOPIC_ACTION_FILLER_SRC}(?:get(?:s|ting)?|took|take(?:s|n|ing)?)\\s+${BANNED_TOPIC_GAP_SRC}(?:wildlife|animals?|raccoons?|squirrels?|opossums?|armadillos?|bats?|snakes?|birds?)\\b[^.!?\\n]{0,20}?\\bout\\b`,
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)|let\\s+(?:us|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)))\\s+${NON_NEGATED_FILLER_SRC}(?:sell|market|canvass)\\w*\\s+${BANNED_TOPIC_GAP_SRC}door[-\\s]?to[-\\s]?door\\b`,
  // The insulation VERB is the same offering as the noun (Codex PR r21):
  // "we insulate attics", "our technicians can insulate your attic". The
  // aux-framing group rides along so the can/are-trained-to forms are
  // covered; an OBJECT is required so informational verb use ("insulating
  // an attic reduces…") has no first-person service anchor.
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)|let\\s+(?:us|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)))\\s+${BANNED_TOPIC_AUX_FRAMING_SRC}${BANNED_TOPIC_ACTION_FILLER_SRC}insulates?\\s+(?:(?!${NEGATION_WORD_SRC}\\b)[\\w'’-]+\\s+){0,2}?(?:attics?|homes?|houses?|crawl\\s?spaces?|walls?|ceilings?|garages?|properties|property)\\b`,
  // NOUN-FIRST and dispatch forms (Codex PR r17): "we make door-to-door
  // sales", "Waves sends salespeople door to door", "our team goes door to
  // door". The sales noun follows the topic here, so the sell/market/canvass
  // verb above never fires. The verb set stays EXPLICIT rather than matching
  // any first-person sentence containing the topic, so third-party prose
  // ("we refer you to companies that go door to door") is not swept in.
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?|reps?|salespeople))\\s+${NON_NEGATED_FILLER_SRC}(?:makes?|made|do(?:es)?|did|runs?|ran|uses?|used|sends?|sent|goes|go|went|knocks?)\\s+${BANNED_TOPIC_GAP_SRC}door[-\\s]?to[-\\s]?door\\b`,
  // Direct banned-service verbs: "we fumigate homes", "our technicians
  // tent homes across Sarasota" — ownership expressed as the action itself.
  // The trailing guard keeps noun usage reached through the filler out
  // ("we offer fumigation REFERRALS" — Codex PR r11 audit); the \b stops
  // \w+ backtracking around the lookahead.
  `\\b(?:${BANNED_TOPIC_WE_SRC}|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)|let\\s+(?:us|waves(?:\\s+pest\\s+control)?|our\\s+(?:team|techs?|technicians?|company|crews?)))\\s+${NON_NEGATED_FILLER_SRC}(?:fumigat\\w+|tents?\\b)\\b(?!\\s+(?:referrals?|partners?|specialists?|${BANNED_TOPIC_INFO_NOUN_SRC}\\b))`,
  // "schedule/book (your) fumigation …" — on OUR pages a bare CTA presents
  // the topic as our service even without "with us" (Codex audit). A
  // THIRD-PARTY referral stays legal via the negative lookahead: "schedule
  // tenting with a licensed structural fumigator" directs elsewhere.
  // The service-noun suffix is committed when present (the middle
  // lookahead forbids skipping it via backtracking — Codex PR r15:
  // "schedule a wildlife removal consultation WITH A LICENSED
  // SPECIALIST" must reach the third-party check with the suffix
  // consumed), and referral nouns after the topic stay legal.
  `\\b(?:schedule|book)\\s+(?:your\\s+|a\\s+|an\\s+)?${BANNED_TOPIC_GAP_SRC}${BANNED_TOPIC_SRC}(?:\\s+(?:services?|treatments?|appointments?|visits?|consultations?|quotes?|estimates?))?\\b(?!\\s+(?:services?|treatments?|appointments?|visits?|consultations?|quotes?|estimates?|referrals?|partners?|specialists?)\\b)(?!\\s+(?:(?:today|now|directly|online|easily|conveniently)\\s+)?(?:with|through)\\s+(?!us\\b|waves\\b))`,
  // REVERSE brand attribution (Codex PR r13 audit): "Wildlife removal by
  // Waves Pest Control", "Raccoon Removal | Waves Pest Control", "attic
  // insulation services from Waves" present the service as ours without a
  // leading we/our. Referral objects and informational framing ("tips on
  // wildlife removal from Waves…") stay legal via the lookarounds.
  // A denial immediately after the attribution keeps educational copy
  // legal (Codex PR r14: "Wildlife removal by Waves Pest Control is not
  // available").
  // An affirmative PASSIVE predicate may sit between the topic and the
  // attribution (Codex PR r22): "Wildlife removal is offered by Waves",
  // "Structural fumigation can be booked through Waves". The matcher wanted
  // the connector immediately after the topic, so the most natural passive
  // phrasing of an offer slipped through. The predicate slot is
  // negation-guarded and `through` joins the connectors, so denials
  // ("is not offered by Waves") still fail the predicate and then fail the
  // bare-connector reading too.
  `(?<!\\b(?:tips?|advice|guides?|information|articles?|posts?|reports?|research|questions?)\\s+(?:on|about|regarding|for)\\s+)\\b${BANNED_TOPIC_SRC}\\b(?!\\s+(?:referrals?|partners?|specialists?|${BANNED_TOPIC_INFO_NOUN_SRC}\\b))(?:\\s+(?:services?|solutions?|programs?|options?|work))?${BANNED_TOPIC_PASSIVE_PREDICATE_SRC}\\s*(?:\\||[-–—:]|\\bby\\b|\\bfrom\\b|\\bwith\\b|\\bthrough\\b)\\s*(?:waves(?:\\s+pest\\s+control)?|us)\\b(?!(?:[^.!?\\n]){0,40}?\\b(?:not|never|isn['’]?t|aren['’]?t|unavailable|no\\s+longer)\\b)`,
  // Standalone transactional service LISTINGS on our surfaces present
  // the banned topic as ours even without we/Waves (Codex PR r16:
  // "Professional raccoon removal services in Sarasota. Schedule
  // today."). The marketing adjective + service noun keeps informational
  // titles ("when to call a wildlife removal specialist") out.
  `\\b(?:professional|expert|local|trusted|affordable|licensed|reliable|top[-\\s]?rated|fast|same[-\\s]?day)\\s+${BANNED_TOPIC_GAP_SRC}${BANNED_TOPIC_SRC}\\s+(?:services?|solutions?)\\b(?!\\s+(?:referrals?|partners?|specialists?))`,
  // Referral framing is exempt on either side of the topic here too
  // (Codex PR r12 audit: "call Waves for a wildlife removal referral" is
  // the wanted copy). The \b before the lookahead stops \w+ backtracking.
  `\\b(?:call|contact|text|email|ask)\\s+(?:us|waves(?:\\s+pest\\s+control)?)\\s+(?:today\\s+)?(?:for|about)\\s+(?:(?!${NEGATION_WORD_SRC}\\b|referrals?\\b|partners?\\b|specialists?\\b)[\\w'’-]+\\s+){0,3}?${BANNED_TOPIC_SRC}\\b(?!\\s+(?:referrals?|partners?|specialists?|${BANNED_TOPIC_INFO_NOUN_SRC}\\b))`,
  // Sales framings: "request a fumigation quote from Waves", "get attic
  // insulation from Waves", "choose Waves for wildlife trapping".
  // The object gap refuses informational nouns (Codex PR r13 audit:
  // "get TIPS ON wildlife removal from Waves" is content, not a sale).
  `\\b(?:request|order|get|book)\\s+(?:a\\s+|an\\s+|your\\s+)?(?:(?!${NEGATION_WORD_SRC}\\b|${BANNED_TOPIC_INFO_NOUN_SRC}\\b|referrals?\\b|partners?\\b|specialists?\\b)[\\w'’-]+\\s+){0,3}?${BANNED_TOPIC_SRC}(?:\\s+(?:quotes?|estimates?|services?|appointments?))?\\s+(?:from|with|through)\\s+(?:us|waves(?:\\s+pest\\s+control)?)\\b`,
  `\\b(?:choose|pick|hire|trust)\\s+(?:us|waves(?:\\s+pest\\s+control)?)\\s+for\\s+${BANNED_TOPIC_GAP_SRC}${BANNED_TOPIC_SRC}`,
];

function bannedTopicFinding(text) {
  const s = normalizeHardCopyText(text);
  for (const src of BANNED_TOPIC_SRCS) {
    const re = new RegExp(src, 'gi');
    let m;
    while ((m = re.exec(s)) !== null) {
      const before = s.slice(Math.max(0, m.index - 80), m.index);
      const sentenceBreak = Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf('\n'));
      const sameSentence = sentenceBreak >= 0 ? before.slice(sentenceBreak + 1) : before;
      // "we do not offer fumigation", "no, our team doesn't do tenting" —
      // the wanted referral phrasing.
      if (DIRECT_NEGATION_BEFORE_RE.test(sameSentence) || NEGATED_SUBJECT_BEFORE_RE.test(sameSentence)) {
        if (m.index === re.lastIndex) re.lastIndex += 1;
        continue;
      }
      return finding('P0', 'BANNED_TOPIC', `Draft presents a service Waves does not offer: "${m[0].trim()}" — door-to-door sales, structural fumigation/tenting, insulation, and wildlife/animal trapping are never our services. Keep any mention purely informational (what it is, when a specialist is needed) with no we/our/schedule/call framing.`);
    }
  }
  return null;
}

// Owner hard rule (2026-07-16): service/location metaTitles are never edited
// by automation. Fires only on refresh drafts AND only when the caller
// supplied the live metaTitle to compare against — a null liveMetaTitle means
// either a non-service target (blog pages don't carry the protected field
// contract) or a caller without the live page, where publishRefresh's field
// freeze is the remaining backstop.
function metaTitleRewriteFinding(frontmatter, { isRefresh = false, liveMetaTitle = null } = {}) {
  if (!isRefresh || liveMetaTitle == null || !String(liveMetaTitle).trim()) return null;
  const draftTitle = frontmatter?.metaTitle;
  if (draftTitle === undefined || !String(draftTitle).trim()) return null; // absent → publisher keeps the live value
  if (String(draftTitle).trim() === String(liveMetaTitle).trim()) return null;
  return finding('P0', 'PROTECTED_META_TITLE_REWRITE',
    `Refresh draft proposes a different metaTitle ("${String(draftTitle).trim().slice(0, 80)}") than the live page's ${String(liveMetaTitle).length}-char metaTitle — service/location metaTitles are never edited (owner rule 2026-07-16). Carry the live metaTitle unchanged or omit the field.`);
}

// Owner rule 2026-07-29: NON-BLOG meta descriptions carry the page's phone as
// the {{cityPhone}} TOKEN (pages render on many domains with different
// tracking numbers — a typed-out number shows the wrong phone); BLOG metas
// carry NO phone and nothing salesy (informational summary + a soft CTA like
// "Learn more on the Waves blog"); every meta caps at 160 rendered chars.
// Enforced here for REFRESH drafts that CHANGE the meta (an unchanged
// carried-over meta is grandfathered — most legacy blog metas predate the
// rule, and parking a body-only refresh on an untouched meta would block the
// whole refresh lane). The metadata-rewrite lane gets the same contract from
// the quality gate's meta_phone_token_present + meta_length_in_bounds.
const LITERAL_PHONE_IN_META_RE = /\(\d{3}\)\s*\d{3}[-.\s]?\d{4}|\b\d{3}[-.]\d{3}[-.]\d{4}\b/;
function metaDescriptionContractFinding(frontmatter, { isRefresh = false, liveMetaDescription = null, targetIsBlog = false } = {}) {
  // SALESY/SOFT-CTA/token definitions shared with the quality gate (single
  // source in title-meta-spam-gate) so the enforcement points can't drift.
  // PHONE_TOKEN_RE covers the publisher's full substitution grammar —
  // whitespace-tolerant, and the phone/tel aliases render a phone too.
  const { SALESY_META_RE, PHONE_TOKEN_RE, CITY_PHONE_TOKEN_RE, endsWithSoftCta, metaHasSalesCopy, BARE_PHONE_DIGITS_RE } = require('./title-meta-spam-gate');
  // Runs on refresh drafts (both contracts, changed metas only) AND on any
  // caller that declares a blog target — the legacy BlogWriter/admin/
  // calendar publishAstro path runs ONLY guardrails (no supporting-blog
  // quality bundle), so gating on isRefresh alone let a scheduled blog meta
  // ship "{{cityPhone}}" or sales copy untouched. A NEW blog meta is always
  // "changed", so the grandfather clause simply never matches there.
  if (!isRefresh && !targetIsBlog) return null;
  const draftMeta = frontmatter?.metaDescription ?? frontmatter?.meta_description;
  if (draftMeta === undefined || !String(draftMeta).trim()) return null; // absent → publisher keeps the live value
  const draftTrim = String(draftMeta).trim();
  // Unchanged vs the caller-supplied live/original value → grandfathered.
  // Refresh passes the live page's meta; remediation passes the pre-fix
  // file's meta; publishAstro (new posts) passes NONE — a new meta is always
  // graded in full.
  if (liveMetaDescription != null && draftTrim === String(liveMetaDescription).trim()) return null;
  if (targetIsBlog) {
    // BARE_PHONE_DIGITS_RE: separator-less "9412972606" slips the shaped
    // regex and the PII scan (known business number) — Codex r4.
    if (PHONE_TOKEN_RE.test(draftTrim) || LITERAL_PHONE_IN_META_RE.test(draftTrim) || BARE_PHONE_DIGITS_RE.test(draftTrim)) {
      return finding('P1', 'BLOG_META_CARRIES_PHONE', 'Blog meta descriptions never carry a phone number (owner rule 2026-07-29: informational summary + soft CTA only).');
    }
    if (SALESY_META_RE.test(draftTrim) || metaHasSalesCopy(draftTrim)) {
      return finding('P1', 'BLOG_META_SALESY', 'Blog meta descriptions stay informational — no sales CTAs or money/deal terms in the final sentence (owner rule 2026-07-29).');
    }
  } else {
    // {{cityPhone}} SPECIFICALLY — phone/tel aliases render the generic line.
    if (!CITY_PHONE_TOKEN_RE.test(draftTrim)) {
      return finding('P1', 'META_MISSING_PHONE_TOKEN', 'Rewritten meta description must contain the {{cityPhone}} token (owner rule 2026-07-29: every non-blog meta carries the page\'s own phone number — phone/tel aliases render the generic line).');
    }
    if (LITERAL_PHONE_IN_META_RE.test(draftTrim)) {
      return finding('P1', 'LITERAL_PHONE_IN_META', 'Meta description contains a typed-out phone number — use the {{cityPhone}} token so each domain renders its own tracking number.');
    }
  }
  const { renderMetaTokens } = require('./title-meta-spam-gate');
  const rendered = renderMetaTokens(draftTrim).trim();
  if (rendered.length > 160) {
    return finding('P1', 'META_OVER_160_RENDERED', `Rewritten meta description renders at ${rendered.length} characters — the cap is 160 (owner rule 2026-07-29).`);
  }
  // LAST, after every P1: the soft-CTA ending is a nudge, never a blocker
  // (owner ruling 2026-07-30) — P2 warns without parking, and the legacy
  // BlogWriter/admin/calendar publishAstro lanes (which run ONLY guardrails,
  // no supporting-blog quality bundle) keep the signal. Ordered here so this
  // single-finding return can never mask a blocking P1 like
  // META_OVER_160_RENDERED (Codex r2 P1).
  if (targetIsBlog && !endsWithSoftCta(draftTrim)) {
    return finding('P2', 'BLOG_META_MISSING_SOFT_CTA', 'Blog meta descriptions should END with a soft CTA like "Learn more on the Waves blog." (nudge only — owner ruling 2026-07-30: never a publish blocker).');
  }
  return null;
}

// A typed-out phone in a draft TITLE ships the wrong tracking number on every
// other domain (titles are multi-domain like metas). Applies to every
// body-content lane — no grandfathering: no live title legitimately carries a
// literal number.
function literalPhoneInTitleFinding(frontmatter) {
  for (const field of ['title', 'metaTitle']) {
    const v = frontmatter?.[field];
    if (v !== undefined && LITERAL_PHONE_IN_META_RE.test(String(v))) {
      return finding('P1', 'LITERAL_PHONE_IN_TITLE', `Draft ${field} contains a typed-out phone number — titles never carry literal numbers (pages render on many domains with different tracking numbers).`);
    }
  }
  return null;
}

/**
 * evaluate(draft, { service, primaryKeyword, domains }) → { pass, findings }
 *
 * draft: { body, frontmatter } (the captured agent draft)
 * service: opportunity/brief service id or category
 * primaryKeyword: from the brief/frontmatter (optional)
 * domains: the multi-domain list to enforce the brand-token check against.
 *   For NEW pages this is the draft's own frontmatter.domains; for REFRESH the
 *   caller MUST pass the LIVE page's domains, because the refresh draft carries
 *   only editable meta and publishRefresh freezes domains from the live page.
 * operatorFaqException: narrow opt-in skip of the FAQ-blocked-service P0 for
 *   operator-authored intercept briefs whose manifest mandates an FAQ (see
 *   the inline note at the call below). Default false — full enforcement.
 * requiredSourceUrls: exact operator-brief must-link citation URLs, on top of
 *   government domains, trusted citation hosts and editorially approved hosts.
 * operatorCitations: operator brief carries source_notes directives (writer
 *   locates the sources itself) — additionally allow curated competitor-source
 *   hosts. Default false; trusted government/reference sources need no flag.
 * allowedInternalLinks: brief-mandated internal link targets
 *   (internal_links_to_add, curated operator hub_link) — allowed for this
 *   draft on top of the static ALLOWED_INTERNAL_LINKS set.
 * isRefresh: the draft rewrites the body of an EXISTING live page. The
 *   structure-of-new-content checks (component allowlist, internal-route
 *   allowlist) are skipped — legacy live bodies predate both policies and a
 *   refresh must not park on links/components it merely preserved. The
 *   citation-residue and off-footprint checks still apply in full (those are
 *   never legitimate, new or old).
 */
function evaluate(draft, { service = null, primaryKeyword = null, domains = null, operatorFaqException = false, requiredSourceUrls = [], operatorCitations = false, competitorPriceCitations = false, forbidAllPrices = false, allowedInternalLinks = [], relatedPostLinks = [], relatedPostHosts = [], relatedPostLinksLive = true, staleRelatedPostLinks = [], publishHosts = [], isRefresh = false, priorBody = null, liveMetaTitle = null, liveMetaDescription = null, targetIsBlog = false, allowedAffiliateProducts = null } = {}) {
  const body = draft?.body || draft?.content || '';
  const frontmatter = draft?.frontmatter || {};
  const kw = primaryKeyword || frontmatter.primary_keyword || frontmatter.primaryKeyword || null;
  const effectiveDomains = Array.isArray(domains) ? domains : (Array.isArray(frontmatter.domains) ? frontmatter.domains : []);

  // Editable meta strings that publishRefresh / publishOrUpdatePage write onto
  // the (possibly multi-domain) live page. A hardcoded price or literal-brand
  // leak hiding only in metaTitle/metaDescription would otherwise slip past the
  // body-only P0 guards. Mirror astro-publisher's REFRESH_EDITABLE_META_FIELDS.
  // Joined as BLOCKS (blank lines): the markdown-aware scanners re-join
  // consecutive prose lines, so single-newline joins would merge the body's
  // last sentence with the title into one pseudo-sentence.
  // Hero-alt is scanned ONLY on lanes that write it: publishRefresh freezes
  // frontmatter and applies just the title/meta fields, so a refresh draft's
  // hero_image_alt (often a copied or hallucinated echo of the live page)
  // never ships — parking a refresh on findings in it would gate text that
  // will not be committed.
  // The 2026-07-29 meta contract REQUIRES {{cityPhone}} in non-blog meta
  // DESCRIPTIONS; it renders through the domains pipeline, not MDX, so the
  // executable-expression P0 must not see it there (it exists for .mdx
  // BODIES, which are scanned unscrubbed). Scrubbed HERE so every caller —
  // gate 3c, the in-loop self-lints, the metadata handler — inherits one
  // behavior. DESCRIPTION FIELDS ONLY: a {{cityPhone}} in a title,
  // metaTitle, or hero alt has no sanctioned use and stays fully validated.
  const metaFields = ['title', 'metaTitle', 'meta_description', 'metaDescription']
    .concat(isRefresh ? [] : ['hero_image_alt'])
    .map((f) => {
      const v = frontmatter[f];
      if (!v) return v;
      return (f === 'meta_description' || f === 'metaDescription')
        ? String(v).replace(SANCTIONED_META_TOKEN_RE, '')
        : v;
    })
    .concat(isRefresh ? [] : [frontmatter.hero_image?.alt])
    .filter(Boolean)
    .map(String)
    .join('\n\n');
  // C2 next_steps render as links on the post: each entry joins the
  // customer-copy scans (and the internal-route gate below) as the exact
  // body link it renders as, "[label](href)" — Codex r2 on #5216. Skipped
  // on a refresh, which never ships draft frontmatter beyond the meta
  // fields above.
  const nextStepsLinks = isRefresh ? '' : nextStepsLinkMarkdown(frontmatter);
  const editableMeta = [metaFields, nextStepsLinks].filter(Boolean).join('\n\n');
  const publishableText = editableMeta ? `${body}\n\n${editableMeta}` : body;

  // Refresh grandfathering surface: what the live prior body already
  // carried, by occurrence COUNT — preserving a legacy link/component must
  // not license adding more of it. Built once here; consumed by the two
  // structure gates below.
  const refreshPriorBody = isRefresh && typeof priorBody === 'string' && priorBody.trim() ? priorBody : null;
  const refreshExemptComponents = refreshPriorBody ? collectComponentCounts(refreshPriorBody) : null;
  let refreshExemptRoutes = null;
  if (refreshPriorBody) {
    refreshExemptRoutes = new Map();
    // SAME non-rendered mask as internalRouteFinding's candidate scan — a
    // route that lived only in a fenced/commented example of the prior
    // body grants no exemption for a newly RENDERED occurrence (Codex
    // #3646 r19 P1).
    for (const { norm } of collectInternalDestinations(blankExpressionStringLiterals(blankNonRenderedMarkdown(refreshPriorBody), { attrValues: false }))) {
      refreshExemptRoutes.set(norm, (refreshExemptRoutes.get(norm) || 0) + 1);
    }
  }

  // Licensed identification photos (C3) are committed Astro files embedded
  // by local path; their attribution line links the photo's source page and
  // license deed. Those two exact URLs are allowed for each library photo
  // the RENDERED body actually shows — the same library lookup the quality
  // gate uses, so a new post, a refresh and a remediation revalidation all
  // get the same answer with no brief data (Codex r3 on #5216).
  const photoAllowedUrls = libraryPhotoAttributionUrls(body);

  const findings = [
    // Price must cover everything that ships: body AND meta. Third-party
    // price citations carry their OWN flag, stricter than operatorCitations:
    // category/spoke seeds share the operator_intercept bucket and DO get
    // citation hosts, but only true competitor-intercept briefs may cite
    // competitor prices (Codex: seed lanes auto-publish informational posts
    // and must keep the full price guard).
    // A competitor price needs its source in the draft's unpublished
    // evidence (notes_for_reviewer) or the brief's bound sources.
    priceFinding(publishableText, {
      thirdPartyCitations: competitorPriceCitations,
      forbidAllPrices,
      evidenceUrls: competitorPriceCitations ? priceEvidenceUrls(draft) : [],
      boundSourceUrls: requiredSourceUrls,
    }),
    // Outbound links are scanned across body AND meta too — an injected spam
    // URL hiding in a meta description ships exactly like one in the body.
    externalLinkFinding(publishableText, { operatorCitations, requiredSourceUrls, photoAllowedUrls })
      // A renderer removes Markdown backslash-escapes before it builds a link
      // ("[x](https\://host)" links host), so the escaped text is read
      // unescaped too (Codex r8 on #5191).
      || (publishableText.includes('\\')
        ? externalLinkFinding(require('./competitor-links').unescapeMarkdown(publishableText), { operatorCitations, requiredSourceUrls, photoAllowedUrls })
        : null),
    // Owner rulings 2026-09-28: never a link to a competitor's own site, and
    // refuse, don't rewrite. Body, meta and every frontmatter string: the
    // writer's self-lint sends such a draft back for a redraft, and the
    // publisher refuses to commit one (competitor-links.js).
    competitorLinkFinding(publishableText, frontmatter),
    // Affiliate links: blog bodies reference registry product IDs through
    // <AffiliateLink> only (raw tracking URLs stay DISALLOWED_EXTERNAL_LINK
    // above, no bypass). affiliateComponentFindings owns registration,
    // risk-class/label-review, page-class eligibility, disclosure,
    // density/CTA placement, and the refresh no-additions rule.
    ...affiliateComponentFindings(body, editableMeta, frontmatter, { targetIsBlog, isRefresh, priorBody, allowedProducts: allowedAffiliateProducts }),
    // InlineCTA's destination contract holds for EVERY draft (the component
    // is allowlisted outside affiliate posts too) — a javascript: or
    // expression-valued ctaHref must park here, not at the astro gate after
    // a full generation spend.
    inlineCtaContractFinding(body),
    spiderIdBoardContractFinding(body),
    // Brand-token covers body AND meta too, but the hub-anchor exemption applies
    // ONLY to body markdown — editable meta is scanned strictly (a literal hub
    // brand in a spoke's title/description is a real leak, not an anchor).
    brandTokenFinding(body, effectiveDomains, { allowHubAnchor: true }),
    editableMeta ? brandTokenFinding(editableMeta, effectiveDomains, { allowHubAnchor: false }) : null,
    // FAQ + keyword density are body-section concerns only.
    // operatorFaqException is a NARROW, opt-in override of the FAQ-blocked
    // policy: only the autonomous runner sets it, and only for an
    // operator_intercept opportunity whose seeded manifest explicitly
    // requires an FAQ (operator_brief.faq_required — owner directive
    // 2026-06-11: FAQPage on every intercept post). Every other caller
    // (publishAstro, mined opportunities) keeps full enforcement.
    operatorFaqException ? null : faqBlockedFinding(body, service),
    keywordStuffingFinding(body, kw),
    // Stock AI phrases: P2 nudge over body AND meta; never blocks (the pass
    // flag below reads P0/P1 only).
    aiTellPhraseFinding(body, editableMeta),
    // Product/mechanism/inventory claims and prevention promises ship in meta
    // just like in body — scan the full publishable text for both.
    productClaimFinding(publishableText),
    preventionPromiseFinding(publishableText),
    // Compliance language + banned service topics ship in meta just like in
    // body — full publishable text, every lane, no exemptions (W2: the
    // rules were prompt-only until this deterministic backstop).
    reentrySafetyClaimFinding(publishableText),
    bannedTopicFinding(publishableText),
    // Citation residue + off-footprint service claims cover everything that
    // ships (body AND meta) on every lane — neither has a legitimate form.
    citationResidueFinding(publishableText),
    offFootprintCityFinding(publishableText),
    // Fabricated tenure is a brand hard rule (founded 2024) — deterministic
    // backstop to the writer prompt's BRAND FACTS ban, body AND meta.
    tenureClaimFinding(publishableText),
    // Raw markdown tables in blog bodies — <ComparisonTable> only (owner
    // rule 2026-08-27). Body-only (a pipe table can't ship in a meta), with
    // the standard refresh grandfather.
    rawMarkdownTableFinding(body, { targetIsBlog, isRefresh, priorBody }),
    unsupportedBodySyntaxFinding(body, { targetIsBlog, isRefresh, priorBody }),
    // CTA-wording hard rule — every blog lane, with the standard refresh
    // grandfather; the post's service (when the lane knows it) arms the
    // service-tying half too (see forbiddenCtaWordingFinding).
    forbiddenCtaWordingFinding(body, { targetIsBlog, isRefresh, priorBody, service }),
    // next_steps labels render as CTA links too (Codex r7 on #5216); a
    // refresh never ships them (nextStepsLinks is empty there).
    nextStepsLinks ? forbiddenCtaWordingFinding(nextStepsLinks, { targetIsBlog, isRefresh: false, priorBody: null, service }) : null,
    // Component + internal-route allowlists are body-structure policies.
    // Refresh drafts GRANDFATHER what the live prior body already carried
    // (legacy links/components the refresh merely preserves must not park
    // it) but writer ADDITIONS are gated exactly like new content. Without
    // a prior body the gates skip — the quality gate's improvement_over_
    // prior check independently refuses to publish such a refresh. Routes
    // surfaced by check_existing_content ride on the draft payload
    // (checked_existing_routes) so the stored-draft revalidation grants the
    // same allowance the original run did.
    // A refresh with NO prior body cannot separate preserved-legacy from
    // writer additions — fail CLOSED (park for review) rather than skipping
    // the structure gates; a transient load failure here must not become a
    // publish window for dead routes or uncataloged components.
    (isRefresh && !refreshPriorBody)
      ? finding('P1', 'REFRESH_PRIOR_BODY_UNAVAILABLE', 'Refresh draft arrived without the live prior body, so the component/internal-route gates cannot grandfather preserved-legacy content — routed to review (fail closed).')
      : uncatalogedComponentFinding(body, refreshExemptComponents),
    isRefresh ? null : nextStepsFrontmatterFinding(frontmatter, { publishHosts }),
    isRefresh ? null : relatedPostsFrontmatterFinding(frontmatter, { relatedPostLinks, relatedPostLinksLive, staleRelatedPostLinks }),
    (isRefresh && !refreshPriorBody) ? null : internalRouteFinding(nextStepsLinks ? `${body}\n\n${nextStepsLinks}` : body, [
      ...(Array.isArray(allowedInternalLinks) ? allowedInternalLinks : []),
      ...(Array.isArray(draft?.checked_existing_routes) ? draft.checked_existing_routes : []),
    ], refreshExemptRoutes, relatedPostLinks, relatedPostHosts, relatedPostLinksLive, staleRelatedPostLinks),
    // Owner hard rule (2026-07-16): service/location metaTitles — the
    // intentional long near-me titles — are NEVER edited by automation. A
    // refresh draft that proposes a DIFFERENT metaTitle than the live page is
    // parked for review rather than published (found live in three parked
    // 2026-07 drafts that would have replaced ~2,000-char metaTitles with
    // short generic ones). Only enforceable when the caller supplied the live
    // value (the runner's fail-closed liveFm load does); publishRefresh
    // independently freezes the field as the last-resort backstop. An ABSENT
    // or identical draft metaTitle is fine — the publisher keeps the live one.
    metaTitleRewriteFinding(frontmatter, { isRefresh, liveMetaTitle }),
    // Owner rule 2026-07-29: a refresh that CHANGES the meta description must
    // carry {{cityPhone}}, never a literal number, and stay ≤160 rendered.
    metaDescriptionContractFinding(frontmatter, { isRefresh, liveMetaDescription, targetIsBlog }),
    // Typed-out phone in a draft title — wrong number on every other domain.
    literalPhoneInTitleFinding(frontmatter),
  ].filter(Boolean);

  const pass = !findings.some((f) => f.severity === 'P0' || f.severity === 'P1');
  return { pass, findings };
}

module.exports = {
  warmReentrySafetyPatterns,
  evaluate,
  // affiliate-material detector for reuse channels (newsletter validator,
  // social share lanes) — affiliate links are web-only; runs regardless of
  // GATE_AFFILIATE_LINKS so stripping holds while the lane is dark.
  containsAffiliateMaterial,
  // distinct <AffiliateLink> product ids in a body — the runner's
  // affiliate_review park predicate (owner: every affiliate post parks).
  affiliateProductIdsIn,
  // single source of truth for the FAQ-section policy — consumed by
  // blog-writer, writer-agent-config, and content-quality-gate so the
  // generators/gates can never contradict the publish-time guard.
  isFaqBlockedService,
  FAQ_BLOCKED_SERVICES,
  // Topic-name aliases onto blocked ids — the miner's specialty-topic
  // derivation matches these names too, so it can never miss a topic the
  // publish-time guard blocks.
  BLOCKED_SERVICE_ALIASES,
  KEYWORD_DENSITY_MAX,
  // single source of truth for the raw-markdown-table policy — consumed by
  // content-quality-gate's no_raw_markdown_tables hard check so the two
  // enforcement points can never drift.
  hasRawMarkdownTable,
  hasUnpreservedRawTable,
  extractRawMarkdownTables,
  blankNonRenderedMarkdown,
  // next_steps as the "[label](href)" text they render as — the redaction
  // gate scans the same synthesis the guardrails do.
  nextStepsLinkMarkdown,
  maskJsxAttrQuotes,
  blankComments,
  blankNonRenderedMarkdownWithDepths,
  // certainty-only hidden-text blanker — the completion gate judges HTML
  // CTA anchors by their VISIBLE wording.
  blankDefinitelyHiddenContent,
  projectMdxDisplayText,
  // quote-aware tag walker + balanced MDX-expression blanker — the ONE tag
  // scanner (astro-publisher's body-image scan masks with these, never a
  // parallel regex).
  eachTag,
  blankExpressions,
  blankLinkDefinitionsAndTitles,
  blankMarkdownLinkDestinations,
  markdownReferenceDefinitions,
  blankReferenceDefinitions,
  normalizeReferenceLabel,
  parseLinkDestination,
  eachMarkdownLink,
  isThematicBreak,
  isInterruptingBlock,
  blankHiddenContent,
  // fail-closed park for bodies outside the writer's plain Markdown subset
  unsupportedBodySyntax,
  unsupportedBodySyntaxAdded,
  // entity decoder (fail-closed, sentinel for control chars) — consumed by
  // seo-completion-gate so CTA anchors are classified as RENDERED text.
  decodeEntitiesForScan,
  // first-party host set (hub + spoke fleet) — consumed by seo-completion-gate
  // to read absolute Waves URLs as the site-relative paths they are.
  hubHostSet,
  safeFleetUrlPath,
  // single source of truth for the hardcoded-price policy — consumed by
  // seo-completion-gate so the two price P0s can never drift again.
  findHardcodedPrice,
  priceEvidenceUrls,
  isPublicRecordHost,
  isThirdPartyPriceCitation,
  // single source of truth for the re-entry/safety compliance predicate
  // (AGENTS.md "Compliance language on any customer surface") — consumed by
  // comms-lint so the SMS harness can never drift from the publish gate.
  reentrySafetyClaimFinding,
  // single source of truth for the product-claim + prevention-promise
  // policies — consumed by the writer prompts so instruction and enforcement
  // can never drift (same pattern as FAQ_BLOCKED_SERVICES above).
  PRO_PRODUCT_TERMS,
  ACTIVE_INGREDIENT_TERMS,
  // single source of truth for the MDX component vocabulary, the internal
  // link allowlist, and the out-of-footprint city blocklist — consumed by
  // writer-agent-config so the writer's instructions can never drift from
  // what these gates enforce at publish.
  SAFE_MDX_COMPONENTS,
  ALLOWED_INTERNAL_LINKS,
  isKnownGoodInternalRoute,
  // deterministic pre-gate repair for unambiguous citation artifacts —
  // consumed by brief-driven-tools emit_draft; kept here beside
  // CITATION_RESIDUE_RE so stripper and detector can never drift.
  stripCitationResidue,
  PAGE_CITY_SLUGS,
  OUT_OF_AREA_CITY_CANDIDATES,
  // Exported for tests; evaluate() scrubs it from META fields internally,
  // so callers need no pre-scrub of their own.
  SANCTIONED_META_TOKEN_RE,
  outOfAreaCities,
  GEO_COMPOUND_EXEMPT_RE,
  _internals: { closeOfExpressionAt, eachJsxAttr, decodeEntitiesForScan, renderedInternalDestinations, competitorLinkFinding, priceFinding, brandTokenFinding, faqBlockedFinding, keywordStuffingFinding, aiTellPhraseFinding, AI_TELL_PHRASES, blockedServiceCandidates, BLOCKED_SERVICE_ALIASES, externalLinkFinding, allowedLinkHosts, hostAllowed, TRUSTED_CITATION_HOSTS, productClaimFinding, preventionPromiseFinding, uncatalogedComponentFinding, citationResidueFinding, tenureClaimFinding, offFootprintCityFinding, internalRouteFinding, normalizeInternalPath, CITY_SERVICE_LINK_RE, affiliateComponentFindings, collectAffiliateLinkTags, hasServiceCtaLink, inlineCtaContractFinding, nextStepsFrontmatterFinding, relatedPostsFrontmatterFinding, nextStepsLinkMarkdown,
    // #4905 perf regression guard (content-guardrails.test.js): exposes the
    // precompiled reentry-safety RegExp objects so a test can confirm
    // reentrySafetyClaimFinding reuses the SAME objects call over call
    // instead of rebuilding them.
    REENTRY_SAFETY_PATTERNS },
};
