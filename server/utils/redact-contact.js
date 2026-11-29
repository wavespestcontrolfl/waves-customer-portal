// Log-safe text: contact details are scrubbed before an error message reaches a log line
// (AGENTS.md: no PII in logs). Provider and database errors can echo the recipient address.
// The single email redactor; email-template-library re-exports it as redactEmailAddresses.

const DELIM_CHAR = /[\s:<>()"']/;
// E.164 or a formatted 10+ digit run.
const PHONE = /\+?\(?\d[\d\s().-]{8,}\d/g;

function isValidRedactedDomain(domain) {
  return domain.length >= 3 && domain.slice(1, -1).includes('.');
}

function redactTokenEmails(token) {
  if (!token.includes('@')) return token;
  const parts = token.split('@');
  let out = '';
  let needAt = false;
  for (let i = 0; i < parts.length; i++) {
    if (needAt) {
      out += '@';
      needAt = false;
    }
    if (i + 1 < parts.length && parts[i].length > 0 && isValidRedactedDomain(parts[i + 1])) {
      out += '[redacted-email]';
      i += 1;
      needAt = true;
      continue;
    }
    out += parts[i];
    if (i + 1 < parts.length) out += '@';
  }
  return out;
}

function redactEmailAddresses(text) {
  const str = String(text || '');
  if (!str.includes('@')) return str;
  let out = '';
  let runStart = 0;
  for (let i = 0; i <= str.length; i++) {
    if (i < str.length && !DELIM_CHAR.test(str[i])) continue;
    if (i > runStart) out += redactTokenEmails(str.slice(runStart, i));
    if (i < str.length) out += str[i];
    runStart = i + 1;
  }
  return out;
}

function redactContact(text) {
  return redactEmailAddresses(text).replace(PHONE, '[redacted-phone]');
}

module.exports = { redactEmailAddresses, redactContact };
