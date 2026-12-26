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

// Owner 2026-12-26 "fix gaps": a fee the customer was excused from is never marked. Marked only when the total is said to hold
// the fee and nobody says anything unclear about the price after that.
test.each([
  ['the total plus the fee, then skipped', 'Agent: It is $669 plus the $75 same-day fee. We can skip the fee today.\nCaller: Okay.'],
  ['the total plus the fee, nothing after', 'Agent: It is $669 plus the $75 same-day fee.\nCaller: Okay.'],
  ['the fee on top of the total', 'Agent: The same-day fee is $75 on top of $669.\nCaller: Okay.'],
  ['"with a $75 fee" may mean added', "Agent: It's $669 with a $75 same-day fee.\nCaller: Okay."],
  ['the fee, then a total that may or may not hold it', "Agent: The same-day fee is $75. It's $669.\nCaller: Okay."],
  ['included, then skipped by name', "Agent: It's $669 with the same-day fee. We can skip the fee today.\nCaller: Okay."],
  ['included, then skipped a sentence later', "Agent: It's $669 with the same-day fee. Let me see. We can skip that today.\nCaller: Okay."],
  ['included, then skipped in the next turn', "Agent: It's $669 with the same-day fee.\nCaller: Oh.\nAgent: Tell you what. Forget about that today.\nCaller: Okay."],
  ['included, then skipped much later', "Agent: It's $669 with the same-day fee.\nCaller: Okay.\nAgent: Great.\nCaller: Thanks.\nAgent: You know, I'll knock the fee off.\nCaller: Okay."],
  ['skipped as a question', "Agent: It's $669 with the same-day fee. How about we skip that?\nCaller: Okay."],
  ['skipped before the total', "Agent: We can skip the fee today. It's $669 with the same-day fee.\nCaller: Okay."],
  ['the customer asks to drop it and staff say yes', "Agent: It's $594 plus $75 for same day, so $669 total.\nCaller: Can you drop that?\nAgent: Sure."],
  ['the customer says they do not owe it', "Agent: It's $594 plus $75 for same day, so $669 total.\nCaller: I was told members don't pay that.\nAgent: You're right, my mistake."],
  ['dropped, then the total said again', "Agent: It's $594 plus $75 for same day, so $669 total.\nCaller: Can you drop that?\nAgent: Sure.\nCaller: Thanks.\nAgent: So it's $669 with the same-day fee."],
  ['skipped long after the price was agreed', "Agent: It is $669 with the same-day fee.\nCaller: Okay.\nAgent: That is the total.\nCaller: Actually, can we skip that?\nAgent: Sure."],
  ['said to be extra after all', "Agent: It is $669 with the same-day fee.\nCaller: Is that extra?\nAgent: Yes, that is extra."],
  ['staff add it again', "Agent: It is $669 with the same-day fee.\nCaller: Okay.\nAgent: That is $669 and the $75 same-day fee."],
  ['the customer asks if it is in there', "Agent: It is $669 with the same-day fee.\nCaller: Does that include the same-day fee?\nAgent: No."],
  ['taken off with everyday words', "Agent: It is $669 with the same-day fee. We will remove that charge.\nCaller: Okay."],
  ['taken off with "that" alone', "Agent: It is $669 with the same-day fee. We will remove that.\nCaller: Okay."],
  ['all three amounts, but on top', "Agent: It is $594 for removal. The same-day fee is $75 on top of $669.\nCaller: Okay."],
  ['all three amounts, then plus the fee', "Agent: It's $594 and $75 for same day, so $669 plus the same-day fee.\nCaller: Okay."],
  ['a new price with no dollar sign', "Agent: It's $669 with the same-day fee.\nCaller: Hmm.\nAgent: Actually, how about 550?\nCaller: Okay."],
  ['the customer names a price with no dollar sign', "Agent: It's $669 with the same-day fee.\nCaller: Could you do 600\nAgent: Sure."],
  ...['Can you waive the upcharge?', 'Can you skip the rush part?', 'My neighbor got the rush part for free.', 'Leave the rush part out.', 'How about you leave the rush part out?'].flatMap((ask) => [
    [`before agreeing, the customer says: ${ask}`, `Agent: It is $669 with the same-day fee.\nCaller: ${ask}\nAgent: Yes, let's do that.`],
    [`after agreeing, the customer says: ${ask}`, `Agent: It is $669 with the same-day fee.\nCaller: Okay.\nAgent: Perfect.\nCaller: ${ask}\nAgent: Sure.`],
  ]),
  ['asked for when staff ask if there are questions', "Agent: It is $669 with the same-day fee. That is the total. Any questions?\nCaller: Please drop the upcharge.\nAgent: Sure."],
  ['asked for right after an answer', "Agent: It's $669 with the same-day fee.\nCaller: Okay.\nAgent: What is your address?\nCaller: 410 Cedar Lane. Skip the rush part.\nAgent: Sure."],
  ['staff leave it out before the customer agrees', "Agent: It's $669 with the same-day fee. I'll leave the rush part off.\nCaller: Okay."],
  ['left out after no more than a "hmm"', "Agent: It is $669 with the same-day fee. That is the total.\nCaller: Hmm.\nAgent: I'll leave the rush part off.\nCaller: Okay."],
  ['staff leave it out after the customer agreed', "Agent: It's $669 with the same-day fee.\nCaller: Okay.\nAgent: I'll leave the rush part off.\nCaller: Thanks."],
  ['staff offer to leave it out after the customer agreed', "Agent: It's $669 with the same-day fee.\nCaller: Okay.\nAgent: How about we leave the rush part out?\nCaller: Thanks."],
  ['asked for at the end of a question about the time', "Agent: It is $669 with the same-day fee.\nCaller: What time can you get here, and can you leave the rush part off?\nAgent: Sure, we can do that."],
  ['staff leave it out at the end of a question about the address', "Agent: It is $669 with the same-day fee.\nCaller: Okay.\nAgent: What is your address, and should we leave the rush part off?\nCaller: 410 Cedar Lane."],
  ['asked for instead of the address', "Agent: It is $669 with the same-day fee. Can I get your address?\nCaller: Deduct that for me, please.\nAgent: Sure."],
  ['the fee is in the other price', "Agent: It's $594 including the $75 same-day fee. It's $669 for removal and sanitation.\nCaller: Okay."],
  ['the fee is in the other price, said in between', "Agent: Removal is $594. That includes the $75 same-day fee. It is $669 for removal and sanitation.\nCaller: Okay."],
  ['included, but on us', "Agent: It's $669. That's with the same-day fee on us today.\nCaller: Okay."],
  ['the customer says it is too much', "Agent: It is $669 with the same-day fee.\nCaller: That is too much for me.\nAgent: That is okay, we will work with you."],
  ['staff only ask if it is in there', "Agent: It is $669.\nCaller: Okay.\nAgent: Is that with the same-day fee?\nCaller: Okay."],
  ['staff ask it of the total', "Agent: Is it $669 with the same-day fee?\nCaller: Okay."],
  ['the fee is in a second price', "Agent: It's $669 for removal. Sanitation is $75 with the same-day fee.\nCaller: Okay."],
  ['the fee is in a second price, one sentence', "Agent: It's $669 for removal and sanitation is $75 with the same-day fee.\nCaller: Okay."],
  ['the fee is with something else', "Agent: It's $669 for removal. Sanitation is with the same-day fee.\nCaller: Okay."],
  ['skipped, then what it would have been', "Agent: The same-day fee is $75. We can skip that today.\nCaller: What would the total have been?\nAgent: It would be $669. That's with the same-day fee.\nCaller: Okay."],
  ['skipped, then the total', "Agent: The same-day fee is $75. We can skip that today.\nCaller: Okay.\nAgent: It's $669 with the same-day fee.\nCaller: Okay."],
  ['a counteroffer that sounds like a time', "Agent: It is $669 with the same-day fee.\nCaller: I can go to six.\nAgent: Sure, let's do that."],
  ['a total that sounds like a time', "Agent: It is $669 with the same-day fee.\nCaller: Let's set the total at six.\nAgent: That works."],
  ['an offer that sounds like a time, called a price after', "Agent: It is $669 with the same-day fee.\nCaller: Let's do it at six.\nAgent: That price works for us."],
  ['an offer that sounds like a window', "Agent: It is $669 with the same-day fee.\nCaller: Let's do between five and six.\nAgent: That works."],
  ['only if the fee is included', "Agent: It's $669 if the same-day fee is included.\nCaller: Okay.\nAgent: I'll book that for you."],
  ['said in halves, then dropped', "Agent: It's $594 plus $75\nAgent: for same day, so $669.\nCaller: Can you drop the fee?\nAgent: Sure."],
  ['said in halves, and the customer has the last word', "Agent: It's $594 plus $75\nAgent: for same day, so $669.\nCaller: Please drop that."],
  ['a sum with an if', "Agent: The same-day fee is $75, bringing that to $669 if we charge it.\nCaller: Okay."],
  ['the if said first, on its own', "Agent: If we add the same-day fee,\nCaller: Okay.\nAgent: That's $594 plus $75 for same day, so $669.\nCaller: Okay."],
  ['a second total', "Agent: It is $669 with the same-day fee.\nCaller: Okay.\nAgent: That is $75 total with the same-day fee.\nCaller: Okay."],
  ['dropped before staff ever name it', "Caller: Can you drop the same-day fee?\nAgent: Sure, we can skip that.\nCaller: What would it have been?\nAgent: It's $669 with the same-day fee.\nCaller: Okay."],
  ['the $75 dropped before staff ever name the fee', "Caller: Can you take off the $75?\nAgent: Sure, we can skip that.\nCaller: What would the total have been?\nAgent: It is $669 with the same-day fee.\nCaller: Okay."],
  ['the rush charge dropped first', "Caller: Can you skip the rush charge?\nAgent: Sure.\nAgent: It is $669 with the same-day fee.\nCaller: Okay."],
  ['the extra charge dropped first', "Caller: Can you skip the extra charge for same day?\nAgent: Sure, we can skip that.\nCaller: What would the total normally be?\nAgent: It is $669 with the same-day fee.\nCaller: Okay."],
  ['the customer asks about the fee after the total', "Agent: It is $669 with the same-day fee.\nCaller: Is there a same-day fee?\nAgent: No."],
  ['no charge for same day, said first', "Agent: We won't charge for same day.\nCaller: What would it normally cost?\nAgent: It's $669 with the same-day fee.\nCaller: Okay."],
  ['the $75 is for something else', "Agent: Removal is $594. Sanitation is $75 for same day. That's $669 total.\nCaller: Okay."],
  ['the $75 is for something else, one sentence', "Agent: Removal is $594 and sanitation is $75 for same day, so $669.\nCaller: Okay."],
  ['a sanitation charge of $75, said in halves', "Agent: It is $594 for removal, and the sanitation charge is $75\nAgent: for same day, so $669 total.\nCaller: Okay."],
  ['for sanitation we charge $75', "Agent: Removal is $594. For sanitation we charge $75 for same day. That comes to $669.\nCaller: Okay."],
  ['the charge for coming out today is skipped first', "Agent: We'll skip the charge for coming out today.\nCaller: What does it cost?\nAgent: It's $669 with the same-day fee.\nCaller: Okay."],
  ['what it would have been', "Agent: I'll take care of you on that.\nCaller: What would it have been?\nAgent: It's $669 with the same-day fee.\nCaller: Okay."],
  ['what it normally is', "Agent: It's $669 with the same-day fee, normally.\nCaller: Okay."],
  ['free today, then what it would be if not', "Agent: Same-day service is free today.\nCaller: What would it be if it wasn't?\nAgent: It's $669 with the same-day fee.\nCaller: Okay."],
  ['a favor, then what it would be if not', "Agent: I'll take care of that part.\nCaller: What would it be if you didn't?\nAgent: It's $669 with the same-day fee.\nCaller: Okay."],
  ['on us, then the total with it added back', "Agent: Same-day service is on us today.\nCaller: What would it be with that added back in?\nAgent: It's $669 with the same-day fee. That's the total.\nCaller: Okay."],
  ['they will work it out', "Agent: It's $669 with the same-day fee.\nCaller: Okay.\nAgent: We'll work it out."],
  ['no, when nobody asked for questions', "Agent: It's $669 with the same-day fee.\nCaller: No, thank you."],
  ['no, and an offer', "Agent: It's $669 with the same-day fee. Any questions?\nCaller: No, 594 works."],
  ['a sum that starts with an if', "Agent: If we charge the $75 same-day fee, that makes it $669.\nCaller: Okay."],
  ['a counteroffer in words', "Agent: It is $669 with the same-day fee.\nCaller: I can do five nine four dollars.\nAgent: We can do that."],
  ['a counteroffer in words that sounds like a time', "Agent: It is $669 with the same-day fee.\nCaller: Let's go to five ninety four.\nAgent: Sure."],
  ['three amounts and nothing that adds them up', "Agent: It's $594. It's $75 for same day. It's $669.\nCaller: Okay."],
  ['asked for at the end of an answer', "Agent: It is $669 with the same-day fee.\nCaller: Okay.\nAgent: What is your address?\nCaller: 410 Cedar Lane, and please skip the rush part.\nAgent: Sure."],
  ['asked for while answering a question', "Agent: It's $669 with the same-day fee.\nCaller: Okay.\nAgent: What is your address?\nCaller: 410 Cedar Lane, and can you skip the rush part?\nAgent: Sure."],
  ['skipped as the answer about the price', "Agent: It's $669 with the same-day fee. Does that work?\nCaller: Skip the rush part.\nAgent: Sure."],
  ['the customer settles on the list price', "Agent: It's $669 with the same-day fee.\nCaller: Let's do $594.\nAgent: That works."],
  ['a counteroffer with a comma after it', "Agent: It's $669 with the same-day fee.\nCaller: Can you do 600, please?\nAgent: That works."],
  ['a counteroffer with more words after it', "Agent: It's $669 with the same-day fee.\nCaller: I can do 600 I guess\nAgent: Sure."],
  ['a new price', "Agent: It's $669 with the same-day fee.\nCaller: Hmm.\nAgent: How about $550?\nCaller: Okay."],
  ['the list price said last', "Agent: It's $669 with the same-day fee.\nCaller: Hmm.\nAgent: It's $594 today.\nCaller: Okay."],
])('$669 agreed, and the fee may not be in it: %s', (_, transcript) => {
  expect(book(669, transcript)).toEqual({ price: 669, source: 'transcript', officeNote: ASK_OFFICE });
});

test('$75 for something else is not the same-day fee', () => {
  expect(book(274, agent("It's $199. Plus $75 for the cleanup. So $274 today."), { serviceType: 'Dead Rodent Removal' })).toEqual({ price: 274, source: 'transcript', officeNote: ASK_OFFICE });
});

test.each([
  ['the customer repeats the total', "Agent: It's $594 plus $75 for same day, so $669.\nCaller: Okay, $669 is fine, let's do it.\nAgent: Perfect. We will see you at five."],
  ['times and an address after it', "Agent: It is $669 with the same-day fee.\nCaller: Okay.\nAgent: We will see you at 5.\nCaller: That works, see you at 5:30 pm.\nAgent: What is the address?\nCaller: 410 Cedar Lane.\nAgent: And your phone number?\nCaller: It's 239-555-0188."],
  ['the address, the gate and the time', "Agent: It is $669 with the same-day fee.\nCaller: Okay.\nAgent: Can I get your address?\nCaller: It is 410 Cedar Lane.\nAgent: Thank you. What is your name?\nCaller: My name is Sam Example.\nAgent: Got you. We will see you soon.\nCaller: What time will they be here?\nAgent: Around five."],
  ['the arrival time and goodbyes', "Agent: It is $669 with the same-day fee. We can be there between 3 and 5. Any questions?\nCaller: Yes, that works. What time can you make it?\nAgent: The technician will text you around 2.\nCaller: Okay, thanks. Bye.\nAgent: You have a nice day. Bye."],
  ['"for a total of", and you\'re welcome', "Agent: It is $594 plus the $75 same-day fee for a total of $669.\nCaller: Okay, thank you.\nAgent: You're welcome."],
  ['small talk and a price question before it', "Agent: Okay.\nCaller: How much is that going to cost?\nAgent: It's $669 with the same-day fee.\nCaller: Okay."],
  ['the window and all set', "Agent: It is $669 with the same-day fee.\nCaller: Okay.\nAgent: We can come between three and five. You are all set.\nCaller: Great, thanks."],
  ['the fee named before the total', "Agent: There's a $75 same-day fee.\nCaller: Okay.\nAgent: It's $669 with the same-day fee.\nCaller: Okay."],
  ['a name on its own', "Agent: It is $669 with the same-day fee.\nCaller: Okay.\nAgent: What is your name?\nCaller: Sam Example.\nAgent: We'll be there at six."],
  ['no more questions', "Agent: It's $669 with the same-day fee.\nCaller: Okay.\nAgent: Any questions?\nCaller: No, thank you.\nAgent: Is there anything else I can help you with?\nCaller: Nope, that's it."],
  ['the customer asks about the fee first', "Caller: Is there a same-day fee?\nAgent: Yes, there's a $75 same-day fee.\nCaller: Okay.\nAgent: It's $669 with the same-day fee.\nCaller: Yes, I will pay $669."],
  ['the customer asks for same day first', "Caller: I have a dead rat in the attic. Can you come same day?\nAgent: Yes, we do that. Where do you smell it?\nCaller: By the garage.\nAgent: It's $669 with the same-day fee.\nCaller: Okay."],
  ['coming out', "Agent: It's $669 with the same-day fee.\nCaller: Okay. What time can you come out?\nAgent: We will be out between 3 and 5."],
  ['the customer asks what they charge', "Caller: How much do you charge for that?\nAgent: It's $669 with the same-day fee.\nCaller: Yes, $669 works, see you at 5:30 pm."],
  ['a regular customer, and there in half an hour', "Caller: I'm a regular customer.\nAgent: It's $669 with the same-day fee.\nCaller: Okay.\nAgent: The technician will be there in 30 minutes."],
  ['what they charge for the job, and a phone number', "Caller: How much do you charge for dead rat removal?\nAgent: We can do same-day service. It's $594 plus $75 for same day, so $669.\nCaller: Yes, I agree.\nAgent: What's your phone number?\nCaller: (941) 555-0100."],
  ['a house number of 75', "Agent: It's $669 with the same-day fee.\nCaller: Okay.\nAgent: What is your address?\nCaller: 75 Cedar Lane.\nAgent: Thank you."],
  ['the fee is $75, said in between', "Agent: It's $594. The same-day fee is $75. That's $669 total.\nCaller: Okay."],
  ['staff say it again', "Agent: It's $594 plus $75 for same day, so $669.\nCaller: Okay.\nAgent: That's $669 with the same-day fee."],
  ['staff ask if the price is good', "Agent: It's $669 including the $75 same-day fee. Does that price work for you?\nCaller: Yes, that sounds good."],
  ['the pieces said over two turns', "Agent: It's $594.\nCaller: Okay.\nAgent: Plus $75 for same day. That's $669.\nCaller: That works."],
  ...['That works for me.', "That'll be fine, thank you.", "Yes please, let's book it.", 'Okay then, $669 works.', "That's great, sir.", "Okay, let's go ahead with that.", 'Yes. Thank you so much.', 'Okay, sounds good to me.', 'Okay, thank you, have a good day.', 'Okay, when can someone come?', "Okay, I'll see you then.", 'Okay, see you between three and five.', 'Okay, see you in an hour.', 'Yes, I agree.', "Okay, let's book it. Your appointment is confirmed. We're all set.", "Okay. You're scheduled for 5 pm.", 'Okay, that works. Thank you for your help.', 'I accept.', 'Yes. You too, have a good one.', "Yes, book it.\nAgent: You're all set.\nCaller: Great."].map((yes) => [yes, `Agent: It is $669 with the same-day fee.\nCaller: ${yes}\nAgent: Perfect.`]),
])('a plain yes keeps the mark: %s', (_, transcript) => {
  expect(book(669, transcript)).toEqual({ price: 669, source: 'transcript', visitFields: { same_day_fee: 75 } });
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

test('a visit staff typed in gets the note in the booking transaction, matched to the call or booked from it', () => {
  const src = require('node:fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  const callAt = String.raw`\{ call, startedAt: callStartedAt\(call\) \}\);`;
  expect(src).toMatch(new RegExp(String.raw`if \(!stamped\) \{(?:(?!if \(attachable\.ambiguous)[\s\S])*const primaryRow = await noteFeeOnStaffVisit\(trx, await addRenterNoteToVisit\(trx, stamped, [^;]*${callAt}`));
  // A visit staff booked from the call itself already names the call, so the call finds it as its own.
  expect(src).toMatch(new RegExp(String.raw`primaryRow = await noteFeeOnStaffVisit\(trx, await addRenterNoteToVisit\(trx, await appendExcludedAccessNoteOnReusedRow\(trx, primaryRow, [^;]*${callAt}`));
  expect(src.match(/noteFeeOnStaffVisit\(/g)).toHaveLength(2);
});
