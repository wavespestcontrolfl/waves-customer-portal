/**
 * A phone number no other test has.
 *
 * Database tests share one database, and most services find a person by phone. Numbers picked from one small block
 * (+1941555 and four random digits) met by chance, so one test read another's calls, texts or customer and failed now
 * and then. Area codes with a 9 in the middle are never given out, so none of these can reach a real person.
 */
const { randomInt } = require('crypto');

const EXCHANGES = 800;
const LINES = 10_000;
const PER_AREA = EXCHANGES * LINES;
const TOTAL = 80 * PER_AREA; // 640 million: 290-299 to 990-999

let next = randomInt(TOTAL);

function testPhone() {
  const n = next;
  next = (next + 1) % TOTAL;
  const area = Math.floor(n / PER_AREA);
  const areaCode = (2 + Math.floor(area / 10)) * 100 + 90 + (area % 10);
  const exchange = 200 + Math.floor((n % PER_AREA) / LINES);
  return `+1${areaCode}${exchange}${String(n % LINES).padStart(4, '0')}`;
}

module.exports = { testPhone };
