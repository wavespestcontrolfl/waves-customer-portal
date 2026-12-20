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
      "2/3 of the way there. I'm going to circle back tomorrow morning at 7 AM to finish up and do a double coat on the infested area.\n\nDo you have a gate code or garage door code so I can let myself in?",
    );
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
  });
});
