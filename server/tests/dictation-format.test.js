const {
  extractVoiceCommands,
  formatDictationNumbers,
  normalizeSmsPunctuation,
  validateProtectedFacts,
  formatDictationDeterministic,
} = require('../utils/dictation-format');

describe('dictation-format (deterministic $0 layer)', () => {
  test('transforms the exact 6:42 PM Toma screenshot message cleanly', () => {
    const raw = "Two thirds of the way there. I'm going to circle back tomorrow morning at seven to finish up and do a double coat on the infested area, space or break. Do you have a gate code or garage door code so I can let myself in?";
    const { text, commands } = formatDictationDeterministic(raw, { channel: 'sms' });
    expect(commands.breaks).toBe(1);
    expect(text).toBe(
      "Two-thirds of the way there. I'm going to circle back tomorrow morning at 7 AM to finish up and do a double coat on the infested area.\n\nDo you have a gate code or garage door code so I can let myself in?",
    );
    // Visit notes keep numeric fraction shorthand ("2/3").
    expect(formatDictationDeterministic(raw, { channel: 'tech_note' }).text).toMatch(/^2\/3 of the way there\./);
  });

  test('handles spoken paragraph and line break commands without touching normal speech', () => {
    expect(extractVoiceCommands('First part, break. Second part').text).toBe('First part.\n\nSecond part');
    expect(extractVoiceCommands('First part new paragraph second part').text).toBe('First part.\n\nSecond part');
    expect(extractVoiceCommands('Line one new line line two').text).toBe('Line one\nline two');
    // Ordinary speech must NOT insert a paragraph break
    expect(extractVoiceCommands("There's a break in the fence near the pool.").text)
      .toBe("There's a break in the fence near the pool.");
    expect(extractVoiceCommands('Taking a quick lunch break.').text)
      .toBe('Taking a quick lunch break.');
  });

  test('keeps "send now" as literal text (never triggers voice auto-send)', () => {
    const res = extractVoiceCommands('All set for tomorrow morning at 7 AM, send now.');
    expect(res.commands.sendNow).toBeUndefined();
    expect(res.text).toBe('All set for tomorrow morning at 7 AM, send now.');
  });

  test('formats gate codes with leading zeros, decimals with units, fractions, times, and units without guessing AM/PM', () => {
    expect(formatDictationNumbers('Gate code zero zero four seven')).toBe('Gate code 0047');
    expect(formatDictationNumbers('Gate code zero four five pound')).toBe('Gate code 045#');
    expect(formatDictationNumbers('Point zero six percent')).toBe('0.06%');
    expect(formatDictationNumbers('Use one point zero six percent solution.')).toBe('Use 1.06% solution.');
    expect(formatDictationNumbers('Apply point five ounces per gallon')).toBe('Apply 0.5 ounces per gallon');
    expect(formatDictationNumbers('Used one point five gallons and two point two five pounds')).toBe('Used 1.5 gallons and 2.25 pounds');
    expect(formatDictationNumbers('Used twelve point five gallons')).toBe('Used 12.5 gallons');
    expect(formatDictationNumbers('Used twenty-five point five gallons')).toBe('Used 25.5 gallons');
    expect(formatDictationNumbers('Used twenty five point five gallons')).toBe('Used 25.5 gallons');
    expect(formatDictationNumbers('Used one hundred point five gallons')).toBe('Used one hundred point five gallons');
    expect(formatDictationNumbers('One hundred twenty-five point five gallons')).toBe('One hundred twenty-five point five gallons');
    expect(formatDictationNumbers('At this point two treatments should be enough')).toBe('At this point 2 treatments should be enough');
    expect(formatDictationNumbers('At this point five ounces is enough')).toBe('At this point 5 ounces is enough');
    expect(formatDictationNumbers('The entry point five feet above the ground')).toBe('The entry point 5 feet above the ground');
    expect(formatDictationNumbers('At one point five gallons were left')).toBe('At one point 5 gallons were left');
    expect(formatDictationNumbers('There were at one point five gallons left')).toBe('There were at one point 5 gallons left');
    expect(formatDictationNumbers('See you tomorrow morning at seven thirty AM.')).toBe('See you tomorrow morning at seven thirty AM.');
    expect(formatDictationNumbers('See you tomorrow morning at seven thirty-five.')).toBe('See you tomorrow morning at seven thirty-five.');
    expect(formatDictationNumbers('Used one and a half gallons in fifteen minutes')).toBe('Used 1.5 gallons in 15 minutes');
    expect(formatDictationNumbers('Used twenty-one and a half gallons.')).toBe('Used 21.5 gallons.');
    expect(formatDictationNumbers('Seven to nine tomorrow morning')).toBe('7-9 AM tomorrow morning');
    expect(formatDictationNumbers('See you at seven thirty')).toBe('See you at 7:30');
    // Never invent AM or PM when unstated
    expect(formatDictationNumbers('Seven tomorrow')).toBe('Seven tomorrow');
  });

  test('normalizes curly quotes and em-dashes to GSM-7 while keeping accented names', () => {
    expect(normalizeSmsPunctuation('Hi José — we’re “all set”…')).toBe('Hi José - we\'re "all set"...');
  });

  test('validateProtectedFacts blocks dropped numbers, negations, invented words, and reordered negations', () => {
    expect(validateProtectedFacts('Gate code 0047, $61.33, I did not treat the backyard.', 'Gate code 0047, $61.33. I did not treat the backyard.')).toBe(true);
    expect(validateProtectedFacts('Um treated the kitchen, uh, for ghost ants', 'Treated the kitchen for ghost ants.')).toBe(true);
    expect(validateProtectedFacts('Hello, you know, on my way', 'Hello, on my way.')).toBe(true);
    expect(validateProtectedFacts('Would you like service tomorrow?', 'Would you service tomorrow?')).toBe(false);
    expect(validateProtectedFacts('Do you know if we treated?', 'Do if we treated?')).toBe(false);
    expect(validateProtectedFacts('Hi Thomas, see you at 7 AM.', 'Hi Toma, see you at 7 AM.', { verifiedNames: ['Toma Popescu', 'Toma'] })).toBe(true);
    expect(validateProtectedFacts('See you at 2 PM, no wait 3 PM.', 'See you at 3 PM.')).toBe(true);
    expect(validateProtectedFacts('Gate code 0047', 'Gate code 47')).toBe(false);
    expect(validateProtectedFacts('Total is $61.33', 'Total is $61.00')).toBe(false);
    expect(validateProtectedFacts('I did not treat the backyard.', 'I did treat the backyard.')).toBe(false);
    // Strict word-order guard: blocks moving "Do not" between clauses (same negation count, reversed meaning).
    expect(validateProtectedFacts('Do not treat front. Treat back.', 'Treat front. Do not treat back.')).toBe(false);
    expect(validateProtectedFacts('Do not spray the front, spray the back.', 'Do spray the front, not spray the back.')).toBe(false);
    expect(validateProtectedFacts('Treated the kitchen.', 'Treated the kitchen and garage.')).toBe(false);
    // Self-corrections must never strip factual negations like "cannot".
    expect(validateProtectedFacts('We cannot treat Tuesday, no wait Wednesday at the usual time', 'We treat Wednesday at the usual time.')).toBe(false);
    expect(validateProtectedFacts('We cannot treat Tuesday, no wait Wednesday at the usual time', 'We cannot treat Wednesday at the usual time.')).toBe(true);
    // Verified staff/customer names must never mutate commitments ("may" -> "will" when a staff member is named Will).
    expect(validateProtectedFacts('We may be there at noon.', 'We will be there at noon.', { verifiedNames: ['Will'] })).toBe(false);
    expect(validateProtectedFacts('See you June 5.', 'See you Jane 5.', { verifiedNames: ['Jane'] })).toBe(false);
    expect(validateProtectedFacts('Booked for ten tomorrow morning.', 'Booked for Ben tomorrow morning.', { verifiedNames: ['Ben'] })).toBe(false);
    expect(validateProtectedFacts('Please have Mark call me.', 'Please have Mary call me.', { verifiedNames: ['Mark', 'Mary'] })).toBe(false);
    expect(validateProtectedFacts('See you at 7 AM tomorrow.', 'See you at 7 Sam tomorrow.', { verifiedNames: ['Sam'] })).toBe(false);
    expect(validateProtectedFacts('All set. Call me first.', 'All set. Carl me first.', { verifiedNames: ['Carl'] })).toBe(false);
    expect(validateProtectedFacts('We can return in 2 days, no wait 3 days.', 'We can return in 3 days.')).toBe(true);
    expect(validateProtectedFacts('We applied 1.5 oz, no wait 10 minutes before watering.', 'We applied 10 minutes before watering.')).toBe(false);
    // Leading decimal points must never turn into whole numbers (".5 ounces" -> "5 ounces").
    expect(validateProtectedFacts('Apply .5 ounces per gallon.', 'Apply 5 ounces per gallon.')).toBe(false);
    expect(validateProtectedFacts('Apply .5 ounces per gallon.', 'Apply .5 ounces per gallon.')).toBe(true);
    // Self-corrections only drop the corrected value, never preceding qualifiers like "after" or factual phrases like "no wait times".
    expect(validateProtectedFacts('We can come after Tuesday, no wait Wednesday.', 'We can come Wednesday.')).toBe(false);
    expect(validateProtectedFacts('We can come after Tuesday, no wait Wednesday.', 'We can come after Wednesday.')).toBe(true);
    expect(validateProtectedFacts('We have no wait times this week.', 'We have wait times this week.')).toBe(false);
    expect(validateProtectedFacts('We have no wait times this week.', 'We have times this week.')).toBe(false);
    expect(validateProtectedFacts('See you at 2 PM, no wait 3 PM.', 'See you at 2 PM, wait 3 PM.')).toBe(false);
    expect(validateProtectedFacts('We can spray today. No, wait until Friday.', 'We can spray until Friday.')).toBe(false);
    expect(validateProtectedFacts('We can meet 7 AM, no wait. Please call to confirm.', 'We can meet. Please call to confirm.')).toBe(false);
    expect(validateProtectedFacts('You said no. Actually, want to keep the appointment?', 'You want to keep the appointment?')).toBe(false);
    expect(validateProtectedFacts('You said no, actually want to keep the appointment?', 'You want to keep the appointment?')).toBe(false);
    expect(validateProtectedFacts('We can see you at 7 AM, no wait 7 PM tomorrow.', 'We can see you at 7 PM tomorrow.')).toBe(true);
    // Negative signs on dollar amounts and numbers (adjacent or separated, ASCII or Unicode minus) must never disappear.
    expect(validateProtectedFacts('Your balance is -$50.', 'Your balance is $50.')).toBe(false);
    expect(validateProtectedFacts('Your balance is -$50.', 'Your balance is -$50.')).toBe(true);
    expect(validateProtectedFacts('Your balance is − $50.', 'Your balance is $50.')).toBe(false);
    expect(validateProtectedFacts('Your balance is - $50.', 'Your balance is $50.')).toBe(false);
    expect(validateProtectedFacts('Credit (-$50.) applied.', 'Credit ($50.) applied.')).toBe(false);
    // Word <-> numeral equivalence passes for exact 0-99 count values while blocking swaps, unit changes, and dropped hedges.
    expect(validateProtectedFacts('We can return in 2 days.', 'We can return in two days.')).toBe(true);
    expect(validateProtectedFacts('We can return in two days.', 'We can return in 2 days.')).toBe(true);
    expect(validateProtectedFacts('We can return in 2 days.', 'We can return in three days.')).toBe(false);
    expect(validateProtectedFacts('We can return in 2 days.', 'We can return in two weeks.')).toBe(false);
    expect(validateProtectedFacts('2 visits in 3 weeks.', '3 visits in 2 weeks.')).toBe(false);
    expect(validateProtectedFacts('Total is $2.', 'Total is two.')).toBe(false);
    // Protected hyphenated codes and product analyses must never accept number-word substitutions.
    expect(validateProtectedFacts('The gate code is 20-5-1.', 'The gate code is twenty-five one.')).toBe(false);
    expect(validateProtectedFacts('Applied 16-4-8 fertilizer.', 'Applied sixteen four eight fertilizer.')).toBe(false);
    expect(validateProtectedFacts('Check Unit 4 tomorrow.', 'Check Unit four tomorrow.')).toBe(false);
    expect(validateProtectedFacts('Unit 4. Treatment complete.', 'Unit four. Treatment complete.')).toBe(false);
    expect(validateProtectedFacts('Um, a two day wait before mowing.', 'A two-day wait before mowing.')).toBe(true);
    expect(validateProtectedFacts('Twenty-one days, no wait three days before we return.', 'Twenty-three days before we return.')).toBe(false);
    expect(validateProtectedFacts('Twenty-one days, no wait three days before we return.', 'Three days before we return.')).toBe(true);
    expect(validateProtectedFacts('One hundred twenty-one days, no wait three days before we return.', 'One hundred three days before we return.')).toBe(false);
    expect(validateProtectedFacts('One hundred and twenty-one days, no wait three days before we return.', 'Three days before we return.')).toBe(true);
    expect(validateProtectedFacts('Booked for June 4 and 5, no wait 6.', 'Booked for June 6.')).toBe(false);
    expect(validateProtectedFacts('Booked for June 4 and 5, no wait 6.', 'Booked for June 4 and 6.')).toBe(true);
    expect(validateProtectedFacts('Use point twenty-five percent, no wait one percent around the garage.', 'Use point one percent around the garage.')).toBe(false);
    expect(validateProtectedFacts('Use point twenty-five percent, no wait one percent around the garage.', 'Use one percent around the garage.')).toBe(true);
    expect(validateProtectedFacts('At one point 5 gallons, no wait 3 gallons were left.', 'At one point 3 gallons were left.')).toBe(true);
    expect(validateProtectedFacts('At one point 5 gallons, no wait 3 gallons were left.', 'At 3 gallons were left.')).toBe(false);
    expect(validateProtectedFacts('We used one-half gallon, no wait 2 gallons around the garden.', 'We used 2 gallons around the garden.')).toBe(true);
    expect(validateProtectedFacts('We used one-half gallon, no wait 2 gallons around the garden.', 'We used one 2 gallons around the garden.')).toBe(false);
    expect(validateProtectedFacts('We used two and a half gallons, no wait 3 gallons.', 'We used 3 gallons.')).toBe(true);
    expect(validateProtectedFacts('We applied one and three-quarters gallons, no wait 2 gallons.', 'We applied 2 gallons.')).toBe(true);
    expect(validateProtectedFacts('We applied one and three-quarters gallons, no wait 2 gallons.', 'We applied one and 2 gallons.')).toBe(false);
    expect(validateProtectedFacts('Gate code is 4\nTreatment complete.', 'Gate code is four\nTreatment complete.')).toBe(false);
    expect(validateProtectedFacts('Gate code is 1 2 3 4 treatment complete.', 'Gate code is 1 2 3. Four treatment complete.')).toBe(false);
    expect(validateProtectedFacts('We mixed at one point twenty-five percent, no wait two percent around the garage.', 'We mixed at one point two percent around the garage.')).toBe(false);
    expect(validateProtectedFacts('We mixed at one point twenty-five percent, no wait two percent around the garage.', 'We mixed at two percent around the garage.')).toBe(true);
    expect(validateProtectedFacts('Booked your June 4 visit.', 'Booked your June four visit.')).toBe(false);
    expect(validateProtectedFacts('Booked your Dec 4 visit.', 'Booked your Dec four visit.')).toBe(false);
    expect(validateProtectedFacts('Suspected drywood termites in attic.', 'Drywood termites in attic.')).toBe(false);
    expect(validateProtectedFacts('Possibly ghost ants near kitchen.', 'Ghost ants near kitchen.')).toBe(false);
    expect(validateProtectedFacts('Appears to be chinch bug damage.', 'Chinch bug damage.')).toBe(false);
  });

  test('fixes spoken range bug on all channels and applies Microsoft number style on SMS only', () => {
    // Non-SMS (visit notes) converts both ends of spoken ranges consistently.
    expect(formatDictationDeterministic('Recheck in six to eight weeks.', { channel: 'tech_note' }).text).toBe('Recheck in 6 to 8 weeks.');
    expect(formatDictationDeterministic('Mix one to two ounces per gallon.', { channel: 'tech_note' }).text).toBe('Mix 1 to 2 ounces per gallon.');
    expect(formatDictationDeterministic('Point zero six percent mix.', { channel: 'tech_note' }).text).toBe('0.06% mix.');
    expect(formatDictationDeterministic('Treated point five acres.', { channel: 'tech_note' }).text).toBe('Treated point five acres.');
    expect(formatDictationDeterministic('Point five thousand square feet.', { channel: 'tech_note' }).text).toBe('Point five thousand square feet.');

    // SMS table from owner 2026-12-20 number style ruling (synthetic names only).
    const smsCases = [
      ['Hi Testa, we can return in two days.', 'Hi Testa, we can return in two days.'],
      ['Hi Testa, we can return in 2 days.', 'Hi Testa, we can return in two days.'],
      ['We have 2 visits left.', 'We have two visits left.'],
      ['We did 3 treatments this quarter.', 'We did three treatments this quarter.'],
      ['Service runs every 3 months.', 'Service runs every three months.'],
      ['Follow up in six to eight weeks.', 'Follow up in six to eight weeks.'],
      ['Follow up in 6-8 weeks.', 'Follow up in six to eight weeks.'],
      ['In 6\u20138 weeks we return.', 'In six to eight weeks we return.'],
      ['Follow up in six to twelve weeks.', 'Follow up in 6 to 12 weeks.'],
      ['Treated twenty-five thousand square feet.', 'Treated 25,000 square feet.'],
      ['Allow ten to fifteen minutes to dry.', 'Allow 10 to 15 minutes to dry.'],
      ['We reduced activity by fifty percent.', 'We reduced activity by 50 percent.'],
      ['Used 0.06% mix on perimeter.', 'Used 0.06 percent mix on perimeter.'],
      ['Point zero six percent mix.', '0.06 percent mix.'],
      ['We applied a point zero six percent mix.', 'We applied a 0.06 percent mix.'],
      ['Treated one thousand five hundred square feet.', 'Treated 1,500 square feet.'],
      ['Treated 2000 square feet of turf.', 'Treated 2,000 square feet of turf.'],
      ['Treated 12500 square feet of turf.', 'Treated 12,500 square feet of turf.'],
      ['Booked for December fourth.', 'Booked for December 4.'],
      ['Booked for December 4th.', 'Booked for December 4.'],
      ['Booked your June 4th visit.', 'Booked your June 4 visit.'],
      ['Gate code is 4 new line Treatment complete.', 'Gate code is 4\nTreatment complete.'],
      ['2 visits are left on your plan.', 'Two visits are left on your plan.'],
      ['12 stations were checked today.', 'Twelve stations were checked today.'],
      ['Used two and a half gallons around the home.', 'Used 2.5 gallons around the home.'],
      ['Mix one to two ounces per gallon.', 'Mix 1 to 2 ounces per gallon.'],
      ['Keep pets back 3 feet from the edge.', 'Keep pets back 3 feet from the edge.'],
      ['Mark a point three feet from the wall.', 'Mark a point 3 feet from the wall.'],
      ['We can arrive at twelve PM.', 'We can arrive at noon.'],
      ['We can arrive at 12 p.m. tomorrow.', 'We can arrive at noon tomorrow.'],
      ['We can arrive at 12 p.m.', 'We can arrive at noon.'],
      ['12:00 PM works great.', 'Noon works great.'],
      ['9:30 AM works, 12 stations checked in 15 minutes.', '9:30 AM works, 12 stations checked in 15 minutes.'],
      ['Gate code is 1234 and two technicians came.', 'Gate code is 1234 and two technicians came.'],
      ['Found three roaches and two egg cases.', 'Found three roaches and two egg cases.'],
    ];

    for (const [input, expected] of smsCases) {
      const first = formatDictationDeterministic(input, { channel: 'sms' }).text;
      expect(first).toBe(expected);
      // Idempotency: running SMS formatting a second time never mutates output.
      expect(formatDictationDeterministic(first, { channel: 'sms' }).text).toBe(expected);
      // GSM-7 safety: never introduce en/em dashes or curly quotes.
      expect(first).not.toMatch(/[\u2013\u2014\u2018\u2019\u201C\u201D]/);
    }
  });

  test('never corrupts money, addresses, codes, phone numbers, identifiers, or product labels in SMS', () => {
    const immutable = [
      'Your total is $99 and balance is $61.33.',
      'Estimate is $40-$50 depending on square footage.',
      'About sixty one thirty three for the visit.',
      'That is 5 dollars off or 5 bucks credit.',
      'Call 941-555-0175 and use gate code 0047 or 4321#.',
      'Lockbox 2580 is on the side gate.',
      'Service at 1234 Tamiami Trail, Unit 4, Apt 3.',
      '12 Oak St is on the route near I-4.',
      'Check Station 4, Step 2, reply 1 for visit 2 of 3.',
      'Water pH 6 and soil test from 2026 in 34202.',
      'Applied 2,4-D, 16-4-8, 0-0-7, Dominion 2L, Q4 Plus, In2Care, and Tempo 1% Dust.',
      'EPA Reg. No. 7969-210 on file.',
      'We can stop by at 12:30 PM tomorrow.',
      'You may first want to trim the hedges.',
      'Saw two in the kitchen and treated two yards.',
      'Wait a second before letting pets out.',
      'Three quarters left on the plan.',
      '2.5 gallons applied to the lawn.',
      '1. Check the gate latch.',
      'About two to three hundred ants near the porch.',
      'Last 4 of card 4242 is on file.',
      'Treated twenty five hundred square feet.',
      'Allow 1/2 to 3 hours to dry.',
      'Used 16-4-8 bags on the front lawn.',
      'Applied 16 - 4 - 8 bags on the lawn.',
      'I arrived at nine twelve PM.',
      'Booked for 3/12 PM window.',
      'Booked for December 12 PM window.',
      'Two to three thousand square feet of turf.',
      'Treated two point five thousand square feet.',
      'One point five thousand square feet of lawn.',
      'Estimated at one point five thousand square feet.',
      'Treated point five acres along the fence.',
      'Point five thousand square feet of sod.',
      'One hundred and twenty-five thousand square feet.',
      'Gate code is 12-34 treatment complete.',
      'Gate code is now 12-34 treatment complete.',
      'The gate code will be 12-34 treatment complete.',
      'Gate code is 1 2 3 4 treatment complete.',
      'Gate code is 123 4 treatment complete.',
      'Building 2-3 treatment records on file.',
      'Between two and three thousand square feet.',
      'Book for June second week if possible.',
      'June first thing in the morning works.',
      'Pin: 12-34 visits logged.',
      'Booked for Dec 12 PM window.',
      'Booked for Dec. 12 PM window.',
      'Arrival around 9: 12 PM.',
      'Arrival around 9.12 PM.',
      'Applied Tempo 1% dust in wall voids.',
      'Applied LESCO 24-0-11 0.05%Cu 1%Fe to front turf.',
      'Applied LESCO 24-0-11 0.05% Cu 1% Fe to front turf.',
      'Your address is 5 Station Road.',
      'Service at 1234 Ft. Myers Road.',
    ];
    for (const line of immutable) {
      expect(formatDictationDeterministic(line, { channel: 'sms' }).text).toBe(line);
    }
  });
});
