/**
 * A dead rodent job booked by phone for the same day (owner 2026-12-24): the price is always the one agreed on the call. The $75
 * is recorded when that price holds it and staff said so; otherwise the office gets a note. Never a charge nobody agreed to.
 */
process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true';
process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS = 'true';
const { phoneSameDayPrice } = require('../services/phone-same-day-fee');
const { callBookingPriceNote } = require('../services/wdo-booking-price');

const SAID = "Agent: It is $594 for the removal and the sanitation, plus $75 for same day, so $669 total.\nCaller: Okay, that works.";
const COMBO = 'Dead Rodent Removal & Sanitation';
const book = (price, transcript = SAID, extra = {}) => phoneSameDayPrice(
  { price, source: price == null ? null : 'transcript' },
  { serviceType: COMBO, scheduledDate: '2026-12-24', callAt: '2026-12-24T20:15:00Z', transcript, ...extra },
);
const agent = (said) => `Agent: ${said}\nCaller: Okay.`;
const ASK_OFFICE = expect.stringMatching(/was not confirmed from the call.*nothing was added.*only if the customer agreed.*does not already include it/);

test.each([
  ['the combined job', COMBO, 669, "It's $594 plus $75 for same day, so $669 total."],
  ['the combined job in the attic', COMBO, 769, "It's $694, plus a $75 same-day fee. That's $769."],
  ['removal only', 'Dead Rodent Removal', 274, "It's $274 with the same-day fee."],
  ['removal in the attic', 'Dead Rodent Removal', 374, "It's $299. If you want us to come out today, there's an extra $75 for same-day service. That comes to $374."],
  ['a question after it', COMBO, 669, "It's $594 plus $75 for same day, so $669 total. Does that work for you?"],
  ['the total first', COMBO, 669, "It's $669 total. That includes the $75 same-day fee."],
  ['the fee said in words', COMBO, 669, "It's $669, including the seventy-five dollar same-day fee."],
  ['the fee, then the total', COMBO, 669, 'The same-day fee is $75, bringing that to $669.'],
])('the agreed total holds the fee and staff said so: %s', (_, serviceType, price, said) => {
  const priced = book(price, agent(said), { serviceType });
  expect(priced).toEqual({ price, source: 'transcript', visitFields: { same_day_fee: 75 } });
  expect(callBookingPriceNote(priced)).toBe(`Price quoted on call: $${price}.00, same-day fee included.`);
});

// The price agreed is the price, whatever else was said: none of these may turn $594 into $669.
test.each([
  ["It's $594 plus $75 for same day."], ["There's a $75 same-day fee. That's already included in the $594."], ["We don't charge the $75 same-day fee. It's $594."],
  ["It's $594. There's a $75 same-day fee, but I'll eat that."], ["It's $594. There's a $75 same-day fee if you need another visit today."],
])('$594 agreed stays $594, and the office is asked to check: %s', (said) => {
  const priced = book(594, agent(said));
  expect(priced).toEqual({ price: 594, source: 'transcript', officeNote: ASK_OFFICE });
  expect(priced.officeNote).toContain('saved at $594.00');
});

test.each([
  ["It's $669. We won't charge a same-day fee.", ASK_OFFICE], ["It's $669 without the same-day fee.", ASK_OFFICE], ['The same-day fee is $175. It is $669.', ASK_OFFICE],
  ["It's $594 plus $75 for same day, so $669. I'll waive the same-day fee on the next one.", ASK_OFFICE],
  ["There's a $75 same-day fee. I'll waive that. Your total is $669.", ASK_OFFICE], ["There's a $75 same-day fee. We can skip that. Your total is $669.", ASK_OFFICE],
  ["It's $669 with the same-day fee. You know what, I'll waive that.", ASK_OFFICE], ["It's $594 plus $75 for same day.", ASK_OFFICE],
  ["It's $669 including the $75 fee for coming out today.", ASK_OFFICE],
  ["It is $669 for removal and sanitation. There is a $75 same-day fee. We can skip that today.", ASK_OFFICE],
  ["It's $594 plus $75 for same day, so $669 total. We can skip that today.", ASK_OFFICE],
  ["There's a $75 same-day fee. That makes it $669. Let me take that off.", ASK_OFFICE],
  ["It's $669 including $75 for sanitation.", ASK_OFFICE], ["It's $669.", ASK_OFFICE], ['The trap check is $75. We can come today. It is $669.', ASK_OFFICE],
])('$669 agreed is not marked as holding the fee: %s', (said, officeNote) => {
  expect(book(669, agent(said))).toEqual({ price: 669, source: 'transcript', officeNote });
});

test.each([
  ['nobody said it', 594, 'Agent: It is $594 and we can come today.\nCaller: Great.'],
  ['only the caller asked about it', 669, 'Caller: Is there a $75 same-day fee?\nAgent: Let me check on that for you.'],
  ['there is no transcript', 669, null],
])('%s: the price stays as said and the office is asked', (_, price, transcript) => {
  expect(book(price, transcript)).toEqual({ price, source: 'transcript', officeNote: ASK_OFFICE });
});

test('a price that is not the list price plus $75 is never marked', () => {
  expect(book(500)).toEqual({ price: 500, source: 'transcript', officeNote: ASK_OFFICE });
  expect(book(669, SAID, { serviceType: 'Dead Rodent Removal' })).not.toHaveProperty('visitFields');
});

test('who said it must be known: a call Waves placed needs a staff introduction, and the label switch must be on', () => {
  const introduced = `Agent: Hi, this is Sam with Waves Pest Control.\nCaller: Hi.\n${SAID}`;
  expect(book(669, SAID, { outbound: true })).toEqual({ price: 669, source: 'transcript', officeNote: ASK_OFFICE });
  expect(book(669, introduced, { outbound: true })).toMatchObject({ visitFields: { same_day_fee: 75 } });
  jest.isolateModules(() => {
    process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS = 'false';
    try {
      const { phoneSameDayPrice: strict } = require('../services/phone-same-day-fee');
      expect(strict({ price: 669, source: 'transcript' }, { serviceType: COMBO, scheduledDate: '2026-12-24', callAt: '2026-12-24T20:15:00Z', transcript: SAID })).not.toHaveProperty('visitFields');
    } finally { process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS = 'true'; }
  });
  const src = require('node:fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  expect(src).toMatch(/phoneSameDayPrice\(rawBookedPriceInfo, \{[^}]*outbound: isOutboundCall\(call\) \}\)/);
});

test('with new quotes turned off the call still books, at the price agreed, and the office is asked', () => {
  process.env.GATE_DEAD_ANIMAL_REMOVAL = 'false';
  try {
    expect(book(669)).toEqual({ price: 669, source: 'transcript', officeNote: ASK_OFFICE });
  } finally { process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true'; }
});

test('no price said: the visit stays unpriced and the note says so', () => {
  expect(book(null)).toMatchObject({ price: null, officeNote: expect.stringContaining('has no price yet') });
  expect(book(null)).not.toHaveProperty('visitFields');
});

test('the catalog price, which nobody said, is never marked', () => {
  const priced = phoneSameDayPrice({ price: 669, source: 'catalog' }, { serviceType: COMBO, scheduledDate: '2026-12-24', callAt: '2026-12-24T20:15:00Z', transcript: SAID });
  expect(priced).toMatchObject({ price: 669 });
  expect(priced).not.toHaveProperty('visitFields');
});

test('another day, another service, or no call time: nothing changes, not even a note', () => {
  const info = { price: 594, source: 'transcript' };
  expect(book(594, SAID, { scheduledDate: '2026-12-25' })).toEqual(info);
  expect(book(594, SAID, { serviceType: 'Rodent Trapping' })).toEqual(info);
  expect(book(594, SAID, { callAt: null })).toEqual(info);
});

test('the day of the call is the Eastern day', () => {
  // 9:30 PM Eastern on the 24th.
  expect(book(669, SAID, { callAt: '2026-12-25T02:30:00Z' })).toMatchObject({ price: 669, visitFields: { same_day_fee: 75 } });
});

test('the booking writes all three: the total, the fee, and the office note, and the note never reaches the customer', () => {
  const src = require('node:fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  expect(src).toContain('estimated_price: bookedPriceInfo.price, ...bookedPriceInfo.visitFields,');
  // internal_notes comes after the customer's own notes and before booking_source in the row.
  expect(src).toMatch(/internal_notes: \[(?:(?!\n {17}\S)[\s\S])*bookedPriceInfo\.officeNote/);
  expect(src.match(/bookedPriceInfo\.officeNote/g)).toHaveLength(1);
});
