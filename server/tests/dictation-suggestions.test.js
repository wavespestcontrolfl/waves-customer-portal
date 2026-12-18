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
    const s = buildDictationSuggestions('See you at 7:30 and by 2, after 15 minutes at 9 AM.');
    expect(s).toEqual([
      { kind: 'time', found: '7:30', options: ['7:30 AM', '7:30 PM'] },
      { kind: 'time', found: '2', options: ['2 AM', '2 PM'] },
    ]);
  });

  test('caps suggestions at 4 items', () => {
    const s = buildDictationSuggestions('At 1, at 2, at 3, at 4, at 5.');
    expect(s).toHaveLength(4);
  });
});
