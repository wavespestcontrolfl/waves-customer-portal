const { buildDictationSuggestions } = require('../utils/dictation-suggestions');

describe('dictation-suggestions (tap-to-fix chips)', () => {
  test('suggests verified customer name when a close phonetic mishearing appears', () => {
    const s = buildDictationSuggestions('Hi Thomas, I will circle back tomorrow.', {
      recordName: { firstName: 'Toma', lastName: 'Popescu' },
    });
    expect(s).toEqual([{ kind: 'name', found: 'Thomas', options: ['Toma'] }]);
  });

  test('does not suggest when name is already spelled right or word is common English', () => {
    expect(buildDictationSuggestions('Hi Toma, Today and Tomorrow look great.', {
      recordName: { firstName: 'Toma', lastName: 'Popescu' },
    })).toEqual([]);
  });

  test('suggests AM/PM options for bare clock times without touching explicit AM/PM or quantities', () => {
    const s = buildDictationSuggestions('We have 2 dogs. See you at 7:30 and by 2, after 15 minutes at 7:30 PM.');
    expect(s).toEqual([
      { kind: 'time', found: 'at 7:30', options: ['at 7:30 AM', 'at 7:30 PM'] },
      { kind: 'time', found: 'by 2', options: ['by 2 AM', 'by 2 PM'] },
    ]);
  });

  test('caps suggestions at 4 items', () => {
    const s = buildDictationSuggestions('At 1, at 2, at 3, at 4, at 5.');
    expect(s).toHaveLength(4);
  });

  test('ignores fluid-ounce, mixed-fraction, Unicode-fraction, and hyphenated doses and suppresses ambiguous later occurrences', () => {
    expect(buildDictationSuggestions('Mixed Taurus SC at 2 fl oz per gallon.')).toEqual([]);
    expect(buildDictationSuggestions('Applied Bifen at 1 1/2 ounces around patio.')).toEqual([]);
    expect(buildDictationSuggestions('Mixed at 2½ oz. around entry.')).toEqual([]);
    expect(buildDictationSuggestions('Applied at 2-oz per gallon.')).toEqual([]);
    expect(buildDictationSuggestions('Applied at 2.5 oz. Returning at 2.')).toEqual([]);
    expect(buildDictationSuggestions('Applied at 2 oz. Returning at 2.')).toEqual([]);
  });
});
