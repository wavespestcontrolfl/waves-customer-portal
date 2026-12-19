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
    expect(commands.sendNow).toBe(false);
    expect(commands.breaks).toBe(1);
    expect(text).toBe(
      "2/3 of the way there. I'm going to circle back tomorrow morning at 7 AM to finish up and do a double coat on the infested area.\n\nDo you have a gate code or garage door code so I can let myself in?",
    );
  });

  test('handles spoken paragraph and line break commands without touching normal speech', () => {
    expect(extractVoiceCommands('First part, break. Second part').text).toBe('First part.\n\nSecond part');
    expect(extractVoiceCommands('First part new paragraph second part').text).toBe('First part.\n\nSecond part');
    expect(extractVoiceCommands('Line one new line line two').text).toBe('Line one\nline two');
    expect(extractVoiceCommands('Applied Bifen new line .25 ounces').text).toBe('Applied Bifen\n.25 ounces');
    expect(extractVoiceCommands('Applied Bifen new line. 2 ounces').text).toBe('Applied Bifen.\n2 ounces');
    expect(extractVoiceCommands('Applied Bifen. New line. .25 ounces').text).toBe('Applied Bifen.\n.25 ounces');
    expect(extractVoiceCommands('Treated perimeter. Line break. Applied gel bait').text).toBe('Treated perimeter.\nApplied gel bait');
    expect(extractVoiceCommands('Treated patio, line break, checked traps').text).toBe('Treated patio\nchecked traps');
    expect(extractVoiceCommands('Sprayed along the fence. New line. Checked the traps.').text).toBe('Sprayed along the fence.\nChecked the traps.');
    expect(extractVoiceCommands('Found a line break in the irrigation system.').text).toBe('Found a line break in the irrigation system.');
    expect(extractVoiceCommands('Line break in zone 2 near the valve.').text).toBe('Line break in zone 2 near the valve.');
    expect(extractVoiceCommands('Installed a new line for the drip zone.').text).toBe('Installed a new line for the drip zone.');
    // Ordinary speech must NOT insert a paragraph break
    expect(extractVoiceCommands("There's a break in the fence near the pool.").text)
      .toBe("There's a break in the fence near the pool.");
    expect(extractVoiceCommands('Taking a quick lunch break.').text)
      .toBe('Taking a quick lunch break.');
  });

  test('strips trailing "send now" command but preserves normal "I can send now"', () => {
    const cmd = extractVoiceCommands('All set for tomorrow morning at 7 AM, send now.');
    expect(cmd.commands.sendNow).toBe(true);
    expect(cmd.text).toBe('All set for tomorrow morning at 7 AM');

    const safe = extractVoiceCommands('I can send now if you want.');
    expect(safe.commands.sendNow).toBe(false);
    expect(safe.text).toBe('I can send now if you want.');

    expect(extractVoiceCommands('I cannot send now.').commands.sendNow).toBe(false);
    expect(extractVoiceCommands('I can\u2019t send now.').commands.sendNow).toBe(false);
  });

  test('formats gate codes with leading zeros, decimals, fractions, times, and units without guessing AM/PM', () => {
    expect(formatDictationNumbers('Treated zone 2\npoint five ounces of Taurus SC.')).toBe('Treated zone 2\n0.5 ounces of Taurus SC.');
    expect(formatDictationNumbers('Sprayed this morning at two gallons per acre.')).toBe('Sprayed this morning at 2 gallons per acre.');
    expect(formatDictationNumbers('Used Taurus SC this morning at two point five fluid ounces.')).toBe('Used Taurus SC this morning at two point five fluid ounces.');
    expect(formatDictationNumbers('Checked back this morning after two hours.')).toBe('Checked back this morning after 2 hours.');
    expect(formatDictationNumbers('Gate code zero zero four seven')).toBe('Gate code 0047');
    expect(formatDictationNumbers('Gate code zero four five pound')).toBe('Gate code 045#');
    expect(formatDictationNumbers('Point zero six percent')).toBe('0.06%');
    expect(formatDictationNumbers('Use one point zero six percent solution.')).toBe('Use 1.06% solution.');
    expect(formatDictationNumbers('Applied point two five ounces of Taurus.')).toBe('Applied 0.25 ounces of Taurus.');
    expect(formatDictationNumbers('Applied point two-five ounces of Taurus.')).toBe('Applied 0.25 ounces of Taurus.');
    expect(formatDictationNumbers('Sealed an entry point six inches above the ground.')).toBe('Sealed an entry point six inches above the ground.');
    expect(formatDictationNumbers('Applied twelve point five ounces of Taurus.')).toBe('Applied 12.5 ounces of Taurus.');
    expect(formatDictationNumbers('Applied one hundred twelve point five ounces of Taurus.')).toBe('Applied one hundred twelve point five ounces of Taurus.');
    expect(formatDictationNumbers('Used one point five gallons of Bifen.')).toBe('Used 1.5 gallons of Bifen.');
    expect(formatDictationNumbers('Used one hundred five ounces of mix.')).toBe('Used one hundred five ounces of mix.');
    expect(formatDictationNumbers('Used one hundred and five ounces of mix.')).toBe('Used one hundred and five ounces of mix.');
    expect(formatDictationNumbers('Used one hundred, and five ounces of mix.')).toBe('Used one hundred, and five ounces of mix.');
    expect(formatDictationNumbers('Used one hundred-and-five ounces of mix.')).toBe('Used one hundred-and-five ounces of mix.');
    expect(formatDictationNumbers('Used one hundred and five and a half ounces of mix.')).toBe('Used one hundred and five and a half ounces of mix.');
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

  test('validateProtectedFacts blocks dropped, reordered, or fabricated numbers, gate codes, dollar amounts, or negations', () => {
    expect(validateProtectedFacts('Gate code 0047, $61.33, I did not treat the backyard.', 'Gate code 0047, $61.33. I did not treat the backyard.')).toBe(true);
    expect(validateProtectedFacts('See you at 2 PM, no wait 3 PM.', 'See you at 3 PM.')).toBe(true);
    expect(validateProtectedFacts('Gate code 0047', 'Gate code 47')).toBe(false);
    expect(validateProtectedFacts('Total is $61.33', 'Total is $61.00')).toBe(false);
    expect(validateProtectedFacts('Total is $61.33', 'Total is $61.33 plus $10')).toBe(false);
    expect(validateProtectedFacts('Code 0047, total $61.33', 'Code $61.33, total 0047')).toBe(false);
    expect(validateProtectedFacts('Gate 4829, garage 1903, Tuesday no wait Wednesday.', 'Gate 1903, garage 4829, Wednesday.')).toBe(false);
    expect(validateProtectedFacts('Gate 4829, garage 1903, Tuesday no wait Wednesday.', 'Gate 4829, garage 1903, Wednesday.')).toBe(true);
    expect(validateProtectedFacts('Used 2 gallons, no wait 1.5 gallons.', 'Used 1.5 gallons.')).toBe(true);
    expect(validateProtectedFacts('Applied 2 gallons, no wait 3 ounces of Taurus.', 'Applied 3 gallons of Taurus.')).toBe(false);
    expect(validateProtectedFacts('Applied 2 gallons, no wait 3 ounces of Taurus.', 'Applied 3 oz of Taurus.')).toBe(true);
    expect(validateProtectedFacts('Wait 2 days, no wait 3 hours before returning.', 'Wait 3 days before returning.')).toBe(false);
    expect(validateProtectedFacts('Wait 2 days, no wait 3 hours before returning.', 'Wait 3 hrs before returning.')).toBe(true);
    expect(validateProtectedFacts('Used .25 ounces and 2 gallons, actually 3 gallons of water.', 'Used 25 ounces and 3 gallons of water.')).toBe(false);
    expect(validateProtectedFacts('Used .25 ounces and 2 gallons, actually 3 gallons of water.', 'Used 0.25 oz and 3 gal of water.')).toBe(true);
    expect(validateProtectedFacts('I used 1 oz, actually 2.5 g of bait in the kitchen.', 'I used 2.5 kg of bait in the kitchen.')).toBe(false);
    expect(validateProtectedFacts('I used 1 oz, actually 2.5 g of bait in the kitchen.', 'I used 2.5 grams of bait in the kitchen.')).toBe(true);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 hours ago, along the fence.', 'Applied 3 hours ago along the fence.')).toBe(false);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 hours ago, along the fence.', 'Applied 2 gallons, 3 hours ago, along the fence.')).toBe(true);
    expect(validateProtectedFacts('We used 2 gallons, actually 3% strength, around the whole house.', 'We used 3% strength around the whole house.')).toBe(false);
    expect(validateProtectedFacts('We used 2%, actually 3%, around the whole house.', 'We used 3% around the whole house.')).toBe(true);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 feet away from the house.', 'Applied 3 feet away from the house.')).toBe(false);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 feet away from the house.', 'Applied 2 gallons, 3 feet away from the house.')).toBe(true);
    expect(validateProtectedFacts('Applied 2 gallons, actually 300 sq ft around the patio.', 'Applied 300 sq ft around the patio.')).toBe(false);
    expect(validateProtectedFacts('Arrive at 2 PM, actually 3 hours later than planned.', 'Arrive 3 hours later than planned.')).toBe(false);
    expect(validateProtectedFacts('Arrive at 2 PM, actually 3 hours later than planned.', 'Arrive at 2 PM, 3 hours later than planned.')).toBe(true);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 ounces per gallon along the fence.', 'Applied 3 ounces per gallon along the fence.')).toBe(false);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 ounces per gallon along the fence.', 'Applied 2 gallons, 3 ounces per gallon along the fence.')).toBe(true);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 ounces a gallon along the fence.', 'Applied 3 ounces a gallon along the fence.')).toBe(false);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 ounces a gallon along the fence.', 'Applied 2 gallons, 3 ounces a gallon along the fence.')).toBe(true);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 ounces for each gallon along the fence.', 'Applied 3 ounces for each gallon along the fence.')).toBe(false);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 ounces in every gallon along the fence.', 'Applied 3 ounces in every gallon along the fence.')).toBe(false);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 ounces for 1 gallon along the fence.', 'Applied 3 ounces for 1 gallon along the fence.')).toBe(false);
    expect(validateProtectedFacts('Apply 2 ounces per gallon around the foundation.', 'Apply 2 ounces per acre around the foundation.')).toBe(false);
    expect(validateProtectedFacts('Apply 2 ounces per gallon around the foundation.', 'Apply 2 ounces around the foundation.')).toBe(false);
    expect(validateProtectedFacts('Apply 2 ounces per gallon around the foundation.', 'Apply 2 oz per gal around the foundation.')).toBe(true);
    expect(validateProtectedFacts('Apply 2 ounces per 10 gallons around the house.', 'Apply 2 ounces per 100 gallons around the house.')).toBe(false);
    expect(validateProtectedFacts('Apply 2 ounces per 10 gallons around the house.', 'Apply 2 oz per 10 gal around the house.')).toBe(true);
    expect(validateProtectedFacts('Wait 2 to 3 days before mowing.', 'Wait 2 to 8 days before mowing.')).toBe(false);
    expect(validateProtectedFacts('Apply 2 oz. per gallon around the patio.', 'Apply 2 oz. per acre around the patio.')).toBe(false);
    expect(validateProtectedFacts('Applied 2 gallons, actually 3 oz. per gallon around the patio.', 'Applied 3 oz. per gallon around the patio.')).toBe(false);
    expect(validateProtectedFacts('Applied two gallons of Taurus SC.', 'Applied ten gallons of Taurus SC.')).toBe(false);
    expect(validateProtectedFacts('Applied two thirds gallon of Taurus SC.', 'Applied one third gallon of Taurus SC.')).toBe(false);
    // Linear O(n) check: repeated spoken pairs must never trigger exponential backtracking.
    const repeatedPairs = `${'twenty one '.repeat(30)}around the perimeter.`;
    const t0 = Date.now();
    expect(validateProtectedFacts(repeatedPairs, repeatedPairs)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(validateProtectedFacts('Applied one hundred and five ounces of Taurus SC.', 'Applied five ounces of Taurus SC.')).toBe(false);
    expect(validateProtectedFacts('Applied one hundred and five ounces of Taurus SC.', 'Applied one hundred and five gallons of Taurus SC.')).toBe(false);
    expect(validateProtectedFacts('Applied one hundred and five ounces and 3 gallons.', 'Applied 3 gallons and one hundred and five ounces.')).toBe(false);
    expect(validateProtectedFacts('Applied one hundred and five ounces of Taurus SC.', 'Applied one hundred and five ounces of Taurus SC.')).toBe(true);
    expect(validateProtectedFacts('I will arrive at 2pm, actually 3pm tomorrow.', 'I will arrive at 3 PM tomorrow.')).toBe(true);
    expect(validateProtectedFacts('I will arrive at 2 PM, actually 3 PM tomorrow.', 'I will arrive at 3 PM tomorrow.')).toBe(true);
    expect(validateProtectedFacts('Used 2 gallons, no waiting required outside.', 'Used product, no waiting required outside.')).toBe(false);
    expect(validateProtectedFacts('Used 2 gallons, actually finished early.', 'Used product, actually finished early.')).toBe(false);
    expect(validateProtectedFacts('I did not treat the backyard.', 'I did treat the backyard.')).toBe(false);
  });
});
