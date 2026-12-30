'use strict';

// Words into a PDFKit document, shared by the packet (packet.js) and the files Draft reads (draft-files.js).

// The built-in PDF letters cover Western European text. A sign outside them is spelled out, or shows as "?" so it is seen.
const SPELLED = { '\u2044': '/', '\u2212': '-', '\u2010': '-', '\u2011': '-', '\u2265': '>=', '\u2264': '<=', '\u2032': "'", '\u2033': '"', '\t': ' ', '\r': '' };
const PRINTS = /[\n\x20-\x7e\xa0-\xff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/;
const printChar = (char) => SPELLED[char] ?? (PRINTS.test(char) ? char : char.normalize('NFKD').replace(/[\u0300-\u036f\u200b-\u200f\ufe0f]/g, '').replace(/[^\n\x20-\x7e]/g, (part) => SPELLED[part] ?? '?'));
const printable = (text) => [...String(text ?? '').normalize('NFC')].map(printChar).join('');

/** The finished bytes of a PDFKit document. */
const collect = (doc) => new Promise((resolve, reject) => {
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);
});

module.exports = { printable, collect };
