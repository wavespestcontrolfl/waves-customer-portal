const addressparser = require('nodemailer/lib/addressparser');

const MAX_COPIES = 50;
const ADDRESS = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
const ASCII = /^[\x21-\x7e]+$/;
const ADDRESSES = /[^\s@<>(),;:"]+@[^\s@<>(),;:"]+/g;
const flat = (list) => list.flatMap((entry) => (entry.group ? flat(entry.group) : [entry]));

// The Cc or Bcc an operator typed, as bare addresses ready for the header. One entry that is
// not an address refuses the whole line: dropping it would send without someone they named.
function readLine(label, line) {
  if (line == null || line === '') return { value: '' };
  if (typeof line !== 'string') return { error: `${label} must be text.` };
  const entries = flat(addressparser(line));
  if (!entries.length && line.trim()) return { error: `Check the ${label} addresses.` };
  const bad = entries.find(({ address }) => !ADDRESS.test(address || '') || !ASCII.test(address));
  if (bad) return { error: `Check the ${label} address "${(bad.address || bad.name || '').slice(0, 80)}".` };
  // The parser keeps one address per comma and reads the rest as that person's name. A name is
  // fine beside <address>; any other leftover, or an address it dropped, may be someone left out.
  const crowded = entries.find(({ address, name }) => name && !line.includes(`<${address}>`));
  const kept = new Set(entries.map(({ address }) => address.toLowerCase()));
  const lost = (line.match(ADDRESSES) || []).find((typed) => !kept.has(typed.toLowerCase()));
  if (crowded || lost) return { error: `Check the ${label} line near "${crowded?.address || lost}". Put a comma between addresses.` };
  const seen = new Map(entries.map(({ address }) => [address.toLowerCase(), address]));
  if (seen.size > MAX_COPIES) return { error: `${label} can hold up to ${MAX_COPIES} addresses.` };
  return { value: [...seen.values()].join(', ') };
}

function copyRecipients({ cc, bcc } = {}) {
  const ccLine = readLine('Cc', cc), bccLine = readLine('Bcc', bcc);
  const error = ccLine.error || bccLine.error;
  return error ? { error } : { cc: ccLine.value, bcc: bccLine.value };
}

module.exports = { copyRecipients };
