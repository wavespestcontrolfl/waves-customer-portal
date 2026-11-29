'use strict';

const SINGLE_MAILBOX_RE = /^[^\s@,;<>()"]+@(?:[^\s@,;<>()"]+\.)+[^\s@,;<>()"]+$/;

function stripBalancedComments(input) {
  let out = '';
  let depth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '\\' && depth > 0 && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      if (depth === 0) return null;
      depth -= 1;
      out += ' ';
      continue;
    }
    if (depth === 0) out += ch;
  }
  return depth === 0 ? out : null;
}

function parseReplyToHeaders(headers) {
  const rawHeaders = (headers || [])
    .filter((h) => String(h?.name || '').toLowerCase() === 'reply-to')
    .map((h) => String(h?.value ?? ''));
  if (rawHeaders.length === 0) return { replyTo: null, replyToInvalid: false };
  if (rawHeaders.length > 1) return { replyTo: null, replyToInvalid: true };
  const raw = rawHeaders[0].trim();
  if (!raw) return { replyTo: null, replyToInvalid: true };
  const unquoted = raw.replace(/"(?:\\.|[^"\\])*"/g, '');
  if (unquoted.includes('"')) return { replyTo: null, replyToInvalid: true };
  const uncommented = stripBalancedComments(unquoted);
  if (uncommented == null || uncommented.includes(',')) {
    return { replyTo: null, replyToInvalid: true };
  }
  const cleaned = uncommented.trim();
  if (SINGLE_MAILBOX_RE.test(cleaned)) {
    return { replyTo: cleaned, replyToInvalid: false };
  }
  const bracketMatch = cleaned.match(/^([^<>@;]*)<([^<>\s@,;()"]+@[^<>\s@,;()"]+\.[^<>\s@,;()"]+)>$/);
  if (bracketMatch && SINGLE_MAILBOX_RE.test(bracketMatch[2])) {
    return { replyTo: bracketMatch[2], replyToInvalid: false };
  }
  return { replyTo: null, replyToInvalid: true };
}

module.exports = { parseReplyToHeaders };
