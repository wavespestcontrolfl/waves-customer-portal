/**
 * A dead rodent job booked by phone for the same day (owner 2026-12-24): the $75 goes on only when staff said it on the call,
 * and never twice. Otherwise the office gets a note and the customer is charged what was said.
 */
process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true';
const { phoneSameDayPrice } = require('../services/phone-same-day-fee');
const { callBookingPriceNote } = require('../services/wdo-booking-price');

const SAID = 'Agent: It is $594 for the removal and the sanitation. There is a $75 same-day fee to come out today.\nCaller: Okay, that works.';
const COMBO = 'Dead Rodent Removal & Sanitation';
const book = (price, transcript = SAID, extra = {}) => phoneSameDayPrice(
  { price, source: price == null ? null : 'transcript' },
  { serviceType: COMBO, scheduledDate: '2026-12-24', callAt: '2026-12-24T20:15:00Z', transcript, ...extra },
);
const NOT_ON_VISIT = expect.stringContaining('is NOT on this visit');

test.each([
  ['the job price alone', COMBO, 594, 669], ['the total with the fee', COMBO, 669, 669], ['the attic price', COMBO, 694, 769],
  ['removal only', 'Dead Rodent Removal', 199, 274], ['the removal total', 'Dead Rodent Removal', 374, 374],
])('staff said the fee and %s: the visit holds the total, and how much of it is the fee', (_, serviceType, price, total) => {
  const priced = book(price, SAID, { serviceType });
  expect(priced).toMatchObject({ price: total, source: 'transcript', visitFields: { same_day_fee: 75 } });
  expect(priced).not.toHaveProperty('officeNote');
  expect(callBookingPriceNote(priced)).toBe(`Price quoted on call: $${total}.00, same-day fee included.`);
});

test.each([
  ['nobody said it', 'Agent: It is $594 and we can come today.\nCaller: Great.'],
  ['only the caller asked about it', 'Caller: Is there a $75 same-day fee?\nAgent: Let me check on that for you.'],
  ['staff waived it', `${SAID}\nAgent: You know what, I will waive that for you.`],
  ['staff left it off', `${SAID}\nAgent: I will leave that off for you.`],
  ['the caller refused it', 'Agent: There is a $75 same-day fee.\nCaller: I am not paying that.'],
  ['$75 was for something else', 'Agent: The trap check is $75. We can also come today.\nCaller: Okay.'],
  ['it was $175', 'Agent: The same-day fee is $175.\nCaller: Okay.'],
  ['there is no transcript', null],
])('%s: the price stays as said and the office gets a note', (_, transcript) => {
  const priced = book(594, transcript);
  expect(priced).toEqual({ price: 594, source: 'transcript', officeNote: NOT_ON_VISIT });
});

test.each([
  ['a price off the list', 500, SAID],
  ['a list price that staff said already includes it', 594, 'Agent: $594, and that includes the $75 same-day fee.\nCaller: Okay.'],
])('%s: nothing is added, and the office is asked to check', (_, price, transcript) => {
  expect(book(price, transcript)).toEqual({ price, source: 'transcript', officeNote: expect.stringContaining('NOT added; check the price') });
});

test('with new quotes turned off the call still books, at the price said, and the office is asked', () => {
  process.env.GATE_DEAD_ANIMAL_REMOVAL = 'false';
  try {
    expect(book(594)).toEqual({ price: 594, source: 'transcript', officeNote: expect.stringContaining('NOT added; check the price') });
  } finally { process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true'; }
});

test('no price said: the visit stays unpriced', () => {
  expect(book(null)).toMatchObject({ price: null });
  expect(book(null)).not.toHaveProperty('visitFields');
});

test('the catalog price, which nobody said, never gets the fee', () => {
  const priced = phoneSameDayPrice({ price: 594, source: 'catalog' }, { serviceType: COMBO, scheduledDate: '2026-12-24', callAt: '2026-12-24T20:15:00Z', transcript: SAID });
  expect(priced.price).toBe(594);
});

test('another day, another service, or no call time: nothing changes, not even a note', () => {
  const info = { price: 594, source: 'transcript' };
  expect(book(594, SAID, { scheduledDate: '2026-12-25' })).toEqual(info);
  expect(book(594, SAID, { serviceType: 'Rodent Trapping' })).toEqual(info);
  expect(book(594, SAID, { callAt: null })).toEqual(info);
});

test('the day of the call is the Eastern day', () => {
  // 9:30 PM Eastern on the 24th.
  expect(book(594, SAID, { callAt: '2026-12-25T02:30:00Z' })).toMatchObject({ price: 669 });
});

test('the booking writes all three: the total, the fee, and the office note, and the note never reaches the customer', () => {
  const src = require('node:fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  expect(src).toContain('estimated_price: bookedPriceInfo.price, ...bookedPriceInfo.visitFields,');
  // internal_notes comes after the customer's own notes and before booking_source in the row.
  expect(src).toMatch(/internal_notes: \[(?:(?!\n {17}\S)[\s\S])*bookedPriceInfo\.officeNote/);
  expect(src.match(/bookedPriceInfo\.officeNote/g)).toHaveLength(1);
});
