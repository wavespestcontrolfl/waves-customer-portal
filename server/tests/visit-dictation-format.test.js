const { formatVisitNoteTranscript, loadVisitRecordName } = require('../utils/visit-dictation-format');
const { validateProductFill } = require('../services/fast-complete-voice-fill');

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

  test('normalizes compound spoken decimals cleanly so validateProductFill accepts 0.25 fl oz and rejects 5 fl oz', () => {
    const out = formatVisitNoteTranscript('Applied point two five ounces of Taurus SC around entry.');
    expect(out.payload.text).toBe('Applied 0.25 ounces of Taurus SC around entry.');
    const ctx = {
      sheet: 'pest_reservice',
      products: [{ id: 'p-taurus', name: 'Taurus SC', fullName: 'Taurus SC', aliases: ['Taurus'], measure: 'liquid', units: ['fl_oz', 'gal'], catalogMethod: 'perimeter_spray' }],
      productMethods: ['spot_treatment', 'perimeter_spray'],
    };
    const okFill = validateProductFill({
      products: [{ productId: 'p-taurus', amount: 0.25, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: '0.25 ounces of Taurus SC' }],
      unclear: [],
    }, ctx, out.payload.text);
    expect(okFill.products).toEqual([expect.objectContaining({ productId: 'p-taurus', amount: 0.25, unit: 'fl_oz' })]);

    const overdoseFill = validateProductFill({
      products: [{ productId: 'p-taurus', amount: 5, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: '0.25 ounces of Taurus SC' }],
      unclear: [],
    }, ctx, out.payload.text);
    expect(overdoseFill.products[0].amount).toBeNull();

    const twelveHalf = formatVisitNoteTranscript('Applied twelve point five ounces of Taurus SC.');
    expect(twelveHalf.payload.text).toBe('Applied 12.5 ounces of Taurus SC.');
    const twelveFill = validateProductFill({
      products: [{ productId: 'p-taurus', amount: 12.5, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: '12.5 ounces of Taurus SC' }],
      unclear: [],
    }, ctx, twelveHalf.payload.text);
    expect(twelveFill.products).toEqual([expect.objectContaining({ productId: 'p-taurus', amount: 12.5, unit: 'fl_oz' })]);

    const hundredAndFive = formatVisitNoteTranscript('Applied one hundred and five ounces of Taurus SC.');
    expect(hundredAndFive.payload.text).toBe('Applied one hundred and five ounces of Taurus SC.');
    const hundredFill = validateProductFill({
      products: [{ productId: 'p-taurus', amount: 105, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'one hundred and five ounces of Taurus SC' }],
      unclear: [],
    }, ctx, hundredAndFive.payload.text);
    expect(hundredFill.products).toEqual([expect.objectContaining({ productId: 'p-taurus', amount: 105, unit: 'fl_oz' })]);
    const wrongFive = validateProductFill({
      products: [{ productId: 'p-taurus', amount: 5, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'one hundred and five ounces of Taurus SC' }],
      unclear: [],
    }, ctx, hundredAndFive.payload.text);
    expect(wrongFive.products[0].amount).toBeNull();

    const hundredAndFiveHalf = formatVisitNoteTranscript('Applied one hundred and five and a half ounces of Taurus SC.');
    expect(hundredAndFiveHalf.payload.text).toBe('Applied one hundred and five and a half ounces of Taurus SC.');
    const wrongFiveHalf = validateProductFill({
      products: [{ productId: 'p-taurus', amount: 5.5, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'one hundred and five and a half ounces of Taurus SC' }],
      unclear: [],
    }, ctx, hundredAndFiveHalf.payload.text);
    expect(wrongFiveHalf.products[0].amount).toBeNull();

    const hyphenDecimal = formatVisitNoteTranscript('Applied point two-five ounces of Taurus SC.');
    expect(hyphenDecimal.payload.text).toBe('Applied 0.25 ounces of Taurus SC.');
    const hyphenOk = validateProductFill({
      products: [{ productId: 'p-taurus', amount: 0.25, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: '0.25 ounces of Taurus SC' }],
      unclear: [],
    }, ctx, hyphenDecimal.payload.text);
    expect(hyphenOk.products).toEqual([expect.objectContaining({ productId: 'p-taurus', amount: 0.25, unit: 'fl_oz' })]);

    const commaHundred = formatVisitNoteTranscript('Applied one hundred, and five ounces of Taurus SC.');
    expect(commaHundred.payload.text).toBe('Applied one hundred, and five ounces of Taurus SC.');
    const commaWrongFive = validateProductFill({
      products: [{ productId: 'p-taurus', amount: 5, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'one hundred, and five ounces of Taurus SC' }],
      unclear: [],
    }, ctx, commaHundred.payload.text);
    expect(commaWrongFive.products[0].amount).toBeNull();

    const lineBreakDecimal = formatVisitNoteTranscript('Finished patio new line .25 ounces of Taurus SC.');
    expect(lineBreakDecimal.payload.text).toBe('Finished patio\n.25 ounces of Taurus SC.');
    const lineBreakOk = validateProductFill({
      products: [{ productId: 'p-taurus', amount: 0.25, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: '.25 ounces of Taurus SC' }],
      unclear: [],
    }, ctx, lineBreakDecimal.payload.text);
    expect(lineBreakOk.products).toEqual([expect.objectContaining({ productId: 'p-taurus', amount: 0.25, unit: 'fl_oz' })]);
    const lineBreakWrong25 = validateProductFill({
      products: [{ productId: 'p-taurus', amount: 25, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: '.25 ounces of Taurus SC' }],
      unclear: [],
    }, ctx, lineBreakDecimal.payload.text);
    expect(lineBreakWrong25.products[0].amount).toBeNull();

    const hyphenHundred = formatVisitNoteTranscript('Applied one hundred-and-five ounces of Taurus SC.');
    expect(hyphenHundred.payload.text).toBe('Applied one hundred-and-five ounces of Taurus SC.');
    expect(validateProductFill({
      products: [{ productId: 'p-taurus', amount: 5, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'one hundred-and-five ounces of Taurus SC' }],
      unclear: [],
    }, ctx, hyphenHundred.payload.text).products[0].amount).toBeNull();

    const lineBreakSentenceStop = formatVisitNoteTranscript('Used Taurus SC. New line two ounces left in bottle.');
    expect(lineBreakSentenceStop.payload.text).toBe('Used Taurus SC.\n2 ounces left in bottle.');
    expect(validateProductFill({
      products: [{ productId: 'p-taurus', amount: 2, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'Used Taurus SC' }],
      unclear: [],
    }, ctx, lineBreakSentenceStop.payload.text).products[0].amount).toBeNull();

    const afterStopLineBreak = formatVisitNoteTranscript('Used Taurus SC new line. Two ounces left in bottle.');
    expect(afterStopLineBreak.payload.text).toBe('Used Taurus SC.\n2 ounces left in bottle.');
    expect(validateProductFill({
      products: [{ productId: 'p-taurus', amount: 2, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'Used Taurus SC' }],
      unclear: [],
    }, ctx, afterStopLineBreak.payload.text).products[0].amount).toBeNull();

    const decimalHours = formatVisitNoteTranscript('We will return after one point five hours.');
    expect(decimalHours.payload.text).toBe('We will return after 1.5 hours.');
    expect(decimalHours.payload.suggestions).toBeUndefined();

    const irrigationBreak = formatVisitNoteTranscript('Found a line break in the irrigation system near zone 2.');
    expect(irrigationBreak.payload.text).toBe('Found a line break in the irrigation system near zone 2.');
    expect(irrigationBreak.cleaned).toBe(false);

    const bottleAcrossNewline = formatVisitNoteTranscript('The bottle still has two ounces new line Taurus SC was applied outside.');
    expect(bottleAcrossNewline.payload.text).toBe('The bottle still has 2 ounces\nTaurus SC was applied outside.');
    expect(validateProductFill({
      products: [{ productId: 'p-taurus', amount: 2, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'Taurus SC was applied outside' }],
      unclear: [],
    }, ctx, bottleAcrossNewline.payload.text).products[0].amount).toBeNull();

    const decimalAcrossNewline = formatVisitNoteTranscript('Treated zone 2 new line point five ounces of Taurus SC.');
    expect(decimalAcrossNewline.payload.text).toBe('Treated zone 2\n0.5 ounces of Taurus SC.');
    expect(validateProductFill({
      products: [{ productId: 'p-taurus', amount: 2.5, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: '0.5 ounces of Taurus SC' }],
      unclear: [],
    }, ctx, decimalAcrossNewline.payload.text).products[0].amount).toBeNull();

    const fractionAcrossNewline = formatVisitNoteTranscript('Treated zone 2 new line one half ounce of Taurus SC.');
    expect(fractionAcrossNewline.payload.text).toBe('Treated zone 2\n1/2 ounce of Taurus SC.');
    expect(validateProductFill({
      products: [{ productId: 'p-taurus', amount: 0.5, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: '1/2 ounce of Taurus SC' }],
      unclear: [],
    }, ctx, fractionAcrossNewline.payload.text).products[0].amount).toBe(0.5);
    expect(validateProductFill({
      products: [{ productId: 'p-taurus', amount: 2.5, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: '1/2 ounce of Taurus SC' }],
      unclear: [],
    }, ctx, fractionAcrossNewline.payload.text).products[0].amount).toBeNull();

    const rateMorning = formatVisitNoteTranscript('Sprayed this morning at two gallons per acre.');
    expect(rateMorning.payload.text).toBe('Sprayed this morning at 2 gallons per acre.');
  });

  test('loadVisitRecordName applies technicianCurrentVisitFilter for technician requests', async () => {
    const query = {
      join: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue(null),
    };
    const knex = jest.fn(() => query);
    const out = await loadVisitRecordName('svc-reassigned', knex, { techRole: 'technician', technicianId: 'tech-1' });
    expect(out).toBeNull();
    expect(query.where).toHaveBeenCalledWith('scheduled_services.technician_id', 'tech-1');
  });

  test('handles empty input cleanly', () => {
    const out = formatVisitNoteTranscript('   ');
    expect(out.payload).toEqual({ text: '' });
    expect(out.cleaned).toBe(false);
  });
});
