'use strict';

const PLAIN_LOCAL_ATOM_RE = /^[^\s@,;<>()".]+$/;
const DOMAIN_LABEL_RE = /^[^\s@,;<>()".]+$/;

function isValidPlainLocal(local) {
  const atoms = local.split('.');
  return atoms.every((atom) => atom.length > 0 && PLAIN_LOCAL_ATOM_RE.test(atom));
}

function isValidQuotedLocal(local) {
  if (local.length < 3 || !local.startsWith('"') || !local.endsWith('"')) return false;
  for (let i = 1; i < local.length - 1; i += 1) {
    const ch = local[i];
    if (ch === '\r' || ch === '\n') return false;
    if (ch === '\\') {
      if (i + 1 >= local.length - 1) return false;
      i += 1;
      continue;
    }
    if (ch === '"') return false;
  }
  return true;
}

function isValidSingleMailbox(addr) {
  if (!addr || addr.length > 320) return false;
  const at = addr.lastIndexOf('@');
  if (at <= 0 || at === addr.length - 1) return false;
  const local = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  const localOk = local.startsWith('"') ? isValidQuotedLocal(local) : isValidPlainLocal(local);
  if (!localOk) return false;
  const labels = domain.split('.');
  return labels.length >= 2 && labels.every((label) => label.length > 0 && DOMAIN_LABEL_RE.test(label));
}

function scanOutsideQuotesAndComments(raw) {
  let out = '';
  let inQuote = false;
  let commentDepth = 0;
  const unquotedIndices = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (commentDepth > 0) {
      if (ch === '\\' && i + 1 < raw.length) { i += 1; continue; }
      if (ch === '(') { commentDepth += 1; continue; }
      if (ch === ')') {
        commentDepth -= 1;
        if (commentDepth === 0) out += ' ';
      }
      continue;
    }
    if (inQuote) {
      if (ch === '\\' && i + 1 < raw.length) { out += ch + raw[i + 1]; i += 1; continue; }
      out += ch;
      if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') { inQuote = true; out += ch; continue; }
    if (ch === '(') { commentDepth = 1; continue; }
    if (ch === ')') return null;
    unquotedIndices.push(out.length);
    out += ch;
  }
  return inQuote || commentDepth !== 0 ? null : { text: out, unquoted: new Set(unquotedIndices) };
}

function parseSingleReplyToValue(rawValue) {
  const raw = rawValue.trim();
  if (!raw) return null;
  const scanned = scanOutsideQuotesAndComments(raw);
  if (!scanned) return null;
  const { text, unquoted } = scanned;
  const ltPos = [];
  const gtPos = [];
  for (const idx of unquoted) {
    const ch = text[idx];
    if (ch === ',') return null;
    if (ch === '<') ltPos.push(idx);
    if (ch === '>') gtPos.push(idx);
  }
  if (ltPos.length === 0 && gtPos.length === 0) {
    const bare = text.trim();
    return isValidSingleMailbox(bare) ? bare : null;
  }
  if (ltPos.length !== 1 || gtPos.length !== 1 || ltPos[0] >= gtPos[0]) return null;
  const [lt] = ltPos;
  const [gt] = gtPos;
  if (text.slice(gt + 1).trim() !== '') return null;
  for (const idx of unquoted) {
    if (idx < lt && (text[idx] === '@' || text[idx] === ';')) return null;
  }
  const addr = text.slice(lt + 1, gt).trim();
  return isValidSingleMailbox(addr) ? addr : null;
}

function parseReplyToHeaders(headers) {
  const rawHeaders = (headers || [])
    .filter((h) => String(h?.name || '').toLowerCase() === 'reply-to')
    .map((h) => String(h?.value ?? ''));
  if (rawHeaders.length === 0) return { replyTo: null, replyToInvalid: false };
  if (rawHeaders.length > 1) return { replyTo: null, replyToInvalid: true };
  const replyTo = parseSingleReplyToValue(rawHeaders[0]);
  return { replyTo, replyToInvalid: !replyTo };
}

module.exports = { parseReplyToHeaders, isValidSingleMailbox };
