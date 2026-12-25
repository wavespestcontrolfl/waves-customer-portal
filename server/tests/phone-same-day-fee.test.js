/**
 * A dead rodent job booked by phone for the same day (owner 2026-12-24): the $75 goes on only when staff said it on the call,
 * and never twice. Otherwise the office gets a note and the customer is charged what was said.
 */
process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true';
process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS = 'true';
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
  const priced = book(price, SAID.replace('594', price), { serviceType });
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
  expect(priced).toEqual({ price: 594, source: 'transcript', officeNote: expect.stringMatching(/NOT (?:added|on this visit)/) });
});

test('the note says whether the fee came up at all', () => {
  expect(book(594, 'Agent: It is $594 and we can come today.\nCaller: Great.').officeNote).toEqual(NOT_ON_VISIT);
  expect(book(594, `${SAID}\nAgent: You know what, I will waive that for you.`).officeNote).toMatch(/came up on the call.*NOT added; check the price/);
});

// Only a plain "it is $75 on top, for the same day" from staff changes the price.
test.each([
  "It's $594 plus $75 for same day.",
  "It's $594, plus a $75 same-day fee.",
  "It is $594. There's a $75 same-day fee to come out today.",
  "It is $594. There is an extra $75 fee for same-day service.",
  "It's $594. If you want it today, it's an extra $75 for same day.",
  "$594, and it's an additional $75 to come today.",
  "It's $594. The same-day fee is $75.",
  "$594. We do charge a $75 emergency fee.",
  "It's $594 plus another seventy-five dollars for same-day.",
  "It's $594 and $75 extra since it's today.",
  "It's $594 plus $75 today.",
  "It's $594, plus the $75 same-day fee, so $669 total.",
])('added: %s', (said) => {
  expect(book(594, `Agent: ${said}\nCaller: Okay, that works.`)).toMatchObject({ price: 669, visitFields: { same_day_fee: 75 } });
});

test.each([
  "The trap check is $75. We can do same-day removal and sanitation for $594.",
  "There's a $75 same-day fee. That's already included in the $594.",
  "Your total is $594 with the $75 same-day fee.",
  "We don't charge the $75 same-day fee for existing customers. Your total is $594.",
  "The same-day fee is one hundred seventy-five dollars.",
  "It's $594 plus $75 for the trap check, and same-day is fine.",
  "We charge $75 today for the trap check.",
  "There's a $75 same-day fee. Okay? That one's included.",
  "It is $594 plus a $75 same-day fee if it's after 5 PM.",
  "It's $594 with an extra $75 same-day fee in it.",
  "There's a $75 same-day fee. So your total is $594.",
  "It's an extra $75.50 for same day.",
  "Same-day, it's $75 for the trap check.",
  "It's $594. Usually there's an extra $75 for same day.",
  "It's $594 plus $75 today for the trap check.",
  "The $594 includes an extra $75 for same day.",
  "It's an extra $75 same-day fee for the trap visit.",
])('never added: %s', (said) => {
  const priced = book(594, `Agent: ${said}\nCaller: Okay, that works.`);
  expect(priced).toEqual({ price: 594, source: 'transcript', officeNote: expect.stringMatching(/NOT (?:added|on this visit)/) });
});

test.each([
  ['the customer says no', "Agent: It's $594 plus $75 for same day.\nCaller: No, not today then."],
  ['staff take it back in a later turn', 'Agent: $594, plus a $75 same-day fee.\nCaller: Hm.\nAgent: That is included in the price.\nCaller: Okay.'],
  ['staff give the price again without it', 'Agent: $594, plus a $75 same-day fee.\nCaller: Hm.\nAgent: Let us do $594 total.\nCaller: Okay.'],
])('never added when %s', (_, transcript) => {
  expect(book(594, transcript)).toEqual({ price: 594, source: 'transcript', officeNote: expect.stringContaining('NOT added; check the price') });
});

test('an ordinary call: price and fee together, a yes, the address, and the total again', () => {
  const call = `Caller: There is a dead rat in my garage.\nAgent: Okay. It's $594 for the removal and sanitation, plus $75 for same day. Is that okay?
Caller: Yeah, that's fine. When can you come?\nAgent: We can be there between 3 and 5. What is your address?\nCaller: 12 Fixture Street.
Agent: Perfect. The total is $669. See you today.`;
  expect(book(594, call)).toMatchObject({ price: 669, visitFields: { same_day_fee: 75 } });
});

// Found by trying to break earlier versions of the rule.
test.each([
  "Agent: It's $594. There's a $75 same-day fee. I'll eat that. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. We're dropping it. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. That one's on us. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. You're exempt. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. I'll zero that out. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. Let me check. Okay. We can waive it. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee only on weekends. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee for calls past five. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. That only applies after hours. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. That's built into the price. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. That's part of the total. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. That's rolled into that figure. | Caller: Okay.",
  "Agent: It's $594. We used to add $75 for same day. | Caller: Okay.",
  "Agent: It's $594. We stopped charging extra $75 for same day. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee for mosquito treatments. | Caller: Okay.",
  "Agent: It's $594. We charge a $75 emergency fee for bee removal. | Caller: Okay.",
  "Agent: It's $594. It's an extra $75 today for bait stations. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee on return visits. | Caller: Okay.",
  "Agent: It's $594. For tomorrow's second stop, the emergency fee is $75. | Caller: Okay.",
  "Agent: It's $594. Last time we had to add $75 for same day. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee at your other property. | Caller: Okay.",
  "Agent: It's $594. Say you needed us on Christmas, we'd add $75 for same day. | Caller: Okay.",
  "Agent: It's $594. The other company said there's a $75 same-day fee, right? | Caller: Okay.",
  "Agent: It's $594. Our competitors add $75 for same day. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. Your total is five hundred ninety-four dollars. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee, bringing your total to $594. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. Your total is $625. | Caller: Okay.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: I can't afford that.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: I'll only agree to $594 total.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Can you drop that?",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: I thought that was included?",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: I refuse to pay extra.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay, hold on. No, skip the fee.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Can we split the difference? | Agent: Sure.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Can you do $594 all in? | Agent: Yes, I can.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: I'll cover that for you.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: I'll take care of that for you.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: Actually, we can remove that.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: My manager just said we can forget about that.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: I'll make an exception and leave it out.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: That doesn't apply to you.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: That's only for after hours.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: That's only if you need us within an hour.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: That's for weekends only.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: That's already built into the 594.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: That's part of the 594 I quoted you.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: So you're still at 594 all in.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: Sorry, that's for the second visit.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: Sorry, that's for the trap check.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: That's for Friday, not today.",
  "Agent: It's $594. There's a $75 same-day fee. | Caller: Okay. | Agent: Actually, we don't do that anymore.",
  "Agent: Your total with everything included is $594. The same-day fee is $75. | Caller: Okay.",
  "Agent: It's already figured into the $594. The same-day fee is $75. | Caller: Okay.",
  "Agent: I'm waiving this for you, so it's $594. The same-day fee is $75. | Caller: Okay.",
  "Agent: You won't pay a penny above $594. The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 including today's rush charge. The same-day fee is $75. | Caller: Okay.",
  "Agent: The whole job is $594 flat. The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 for today's removal and sanitation. | Caller: What if I need you back out later today? | Agent: The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 for today's removal and sanitation. | Caller: What do you charge for a same-day trap check? | Agent: The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 for today's removal and sanitation. | Caller: What about emergency bee removal? | Agent: The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 for today's removal and sanitation. | Caller: What would it cost to rush the second visit next week? | Agent: The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 for today's removal and sanitation. | Caller: What if I needed someone on a Sunday? | Agent: The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 for today's removal and sanitation. | Caller: What was that fee on my last bill? | Agent: The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 for today's removal and sanitation. | Caller: How much of that is the same-day fee? | Agent: The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 for today's removal and sanitation. | Caller: How much are you waiving? | Agent: The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 for today's removal and sanitation. | Caller: What did the other company say they charge for same day? | Agent: The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 for today's removal and sanitation. | Caller: What's the fee if I call after hours? | Agent: The same-day fee is $75. | Caller: Okay.",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. When did I agree to pay extra?",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. What time can you come without the fee?",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. How soon can you come if I refuse the surcharge?",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. When can you do it for 594 all in?",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. When did you say you'd waive that?",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. | Agent: Does that work for your budget? | Caller: No, I meant 594 all in or I can't do it.",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. | Agent: Does that work for your budget? | Caller: Can we split the difference?",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. | Agent: Does that work for your budget? | Caller: I can only do 594.",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. | Agent: Does that work for your budget? | Caller: No, I don't agree to the surcharge.",
  "Agent: We can do it today for $594. | Caller: How much more would your competitor charge? | Agent: They quoted me this morning. Their base is $594. There's a $75 same-day fee. | Caller: Okay.",
  "Agent: It's $594 for today. | Caller: What if I need emergency service next time? | Agent: We charge a $75 emergency fee. | Caller: Thanks.",
  "Agent: It's $594 for today. | Caller: What's the same-day fee you're taking off? | Agent: The same-day fee is $75. | Caller: Thank you.",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. | Agent: Can I get your address? | Caller: No, I can't do that.",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. | Agent: Can I get your address? | Caller: That's too much for me.",
  "Agent: It's $594. There's a $75 same-day fee if you need another visit today. | Caller: Okay.",
  "Agent: It's $594, plus $75 for an additional job today. | Caller: Okay.",
  "Agent: It's $594 plus $75 for same day. | Caller: Okay. | Agent: What is your address? | Caller: 12 Fixture Street. | Agent: Actually, my manager says that doesn't apply to you.",
])('a charge nobody agreed to: %s', (call) => {
  expect(book(594, call.split(' | ').join('\n')).price).toBe(594);
});

test('a price that already holds the fee is marked, however the amount is punctuated', () => {
  const priced = book(669, 'Agent: The same-day fee is $75, bringing that to $669.\nCaller: Okay.');
  expect(priced).toMatchObject({ price: 669, visitFields: { same_day_fee: 75 } });
});

test.each([
  ["It's $669 with the same-day fee.", true], ["It's $669, including the $75 same-day fee.", true], ["It's $594 plus $75 for same day.", true],
  ["It's $669. We won't charge a same-day fee.", false], ["It's $669 without the same-day fee.", false], ["It's $669.", false],
])('a price of $669 is never changed, and is marked only when staff said the fee is in it: %s', (said, marked) => {
  const priced = book(669, `Agent: ${said}\nCaller: Okay.`);
  expect(priced.price).toBe(669);
  expect(priced.visitFields).toEqual(marked ? { same_day_fee: 75 } : undefined);
});

test('who said it must be known: a call Waves placed needs a staff introduction, and the label switch must be on', () => {
  const plain = "Agent: It's $594 plus $75 for same day.\nCaller: Okay.";
  const introduced = `Agent: Hi, this is Sam with Waves Pest Control.\nCaller: Hi.\n${plain}`;
  expect(book(594, plain, { outbound: true })).toMatchObject({ price: 594, officeNote: expect.stringContaining('NOT added') });
  expect(book(594, introduced, { outbound: true })).toMatchObject({ price: 669 });
  jest.isolateModules(() => {
    process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS = 'false';
    try {
      const { phoneSameDayPrice: strict } = require('../services/phone-same-day-fee');
      expect(strict({ price: 594, source: 'transcript' }, { serviceType: COMBO, scheduledDate: '2026-12-24', callAt: '2026-12-24T20:15:00Z', transcript: plain }).price).toBe(594);
    } finally { process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS = 'true'; }
  });
  const src = require('node:fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  expect(src).toMatch(/phoneSameDayPrice\(rawBookedPriceInfo, \{[^}]*outbound: isOutboundCall\(call\) \}\)/);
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
