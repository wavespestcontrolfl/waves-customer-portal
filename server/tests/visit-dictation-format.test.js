const { formatVisitNoteTranscript } = require('../utils/visit-dictation-format');

describe('visit-dictation-format', () => {
  test('returns plain { text } unchanged when nothing needs deterministic formatting', () => {
    const out = formatVisitNoteTranscript('Treated exterior perimeter and lanai with Taurus SC.');
    expect(out.payload).toEqual({ text: 'Treated exterior perimeter and lanai with Taurus SC.' });
    expect(out.cleaned).toBe(false);
  });

  test('formats percentages, fractions, gate codes, and spoken breaks at $0 with rawText for Undo', () => {
    const raw = 'Used two thirds gallon at point zero six percent. New paragraph gate code zero zero four seven pound.';
    const out = formatVisitNoteTranscript(raw);
    expect(out.cleaned).toBe(true);
    expect(out.payload.text).toBe('Used 2/3 gallon at 0.06%.\n\nGate code 0047#.');
    expect(out.payload.cleaned).toBe(true);
    expect(out.payload.rawText).toBe(raw);
  });

  test('respells customer first name from verified record and emits tap-to-fix suggestions & money warnings', () => {
    const raw = 'Hi Sarah, quoted sixty-one thirty-three dollars for follow-up at 7:30.';
    const out = formatVisitNoteTranscript(raw, { recordName: { firstName: 'Sara', lastName: 'Sample' } });
    expect(out.payload.text).toContain('Hi Sara,');
    expect(out.payload.money?.changes?.length || out.payload.money?.ambiguous?.length).toBeGreaterThan(0);
    expect(out.payload.suggestions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'time', found: 'at 7:30', options: ['at 7:30 AM', 'at 7:30 PM'] }),
      ]),
    );
  });

  test('handles empty input cleanly', () => {
    const out = formatVisitNoteTranscript('   ');
    expect(out.payload).toEqual({ text: '' });
    expect(out.cleaned).toBe(false);
  });
});
