const { formatVisitNoteTranscript, loadVisitRecordName } = require('../utils/visit-dictation-format');
const { validateProductFill } = require('../services/fast-complete-voice-fill');

describe('visit-dictation-format', () => {
  test('returns plain { text } unchanged when nothing needs deterministic formatting', () => {
    const out = formatVisitNoteTranscript('Treated exterior perimeter and lanai with Taurus SC.');
    expect(out.payload).toEqual({ text: 'Treated exterior perimeter and lanai with Taurus SC.' });
    expect(out.cleaned).toBe(false);
  });

  test('returns rawText for Undo when verified record name respelling changes the visit note', () => {
    const raw = 'Hi Sarah, treated the side gate and perimeter.';
    const out = formatVisitNoteTranscript(raw, { recordName: { firstName: 'Sara', lastName: 'Sample' } });
    expect(out.cleaned).toBe(true);
    expect(out.payload.text).toBe('Hi Sara, treated the side gate and perimeter.');
    expect(out.payload.cleaned).toBe(true);
    expect(out.payload.rawText).toBe(raw);
  });

  test.each([
    ['Apply now Repellent or repellent solutions outside.', 'Apply non-repellent or repellent solutions outside.'],
    ['Now repellent solutions close to the foundation.', 'Non-repellent solutions close to the foundation.'],
    ['Used navi repellent inside and now repellents outside.', 'Used non-repellent inside and non-repellents outside.'],
    ['Applied now repellant indoors.', 'Applied non-repellent indoors.'],
  ])('writes the misheard "non-repellent" back, with Undo: %s', (heard, text) => {
    expect(formatVisitNoteTranscript(heard)).toMatchObject({ cleaned: true, nameFixes: 0, payload: { text, cleaned: true, rawText: heard } });
  });

  test.each([
    'Applied non-repellent and repellent solutions outside.',
    'Treated the lanai now, repellent on the exterior only.',
    'Treated the lanai now. Repellent on the exterior only.',
    'Did not use repellent today; the yard is now treated.',
    'The snow repellent coating is peeling.',
  ])('leaves other repellent wording alone: %s', (heard) => {
    expect(formatVisitNoteTranscript(heard)).toEqual({ payload: { text: heard }, cleaned: false, nameFixes: 0 });
  });

  test('never emits SMS money or word-replacement suggestions that could alter pesticide doses or mixing rates', () => {
    const hallDose = formatVisitNoteTranscript('Half an ounce of Taurus SC around the entry.', {
      recordName: { firstName: 'Sam', lastName: 'Hall' },
    });
    expect(hallDose.payload).toEqual({ text: 'Half an ounce of Taurus SC around the entry.' });

    const mixRate = formatVisitNoteTranscript('Mix rate one hundred to one with Taurus SC.');
    expect(mixRate.payload).toEqual({ text: 'Mix rate one hundred to one with Taurus SC.' });
  });

  test('keeps spoken pesticide doses, mixing rates, and field prose untouched so validateProductFill stays exact', () => {
    const ctx = {
      sheet: 'pest_reservice',
      products: [{ id: 'p-taurus', name: 'Taurus SC', fullName: 'Taurus SC', aliases: ['Taurus'], measure: 'liquid', units: ['fl_oz', 'gal'], catalogMethod: 'perimeter_spray' }],
      productMethods: ['spot_treatment', 'perimeter_spray'],
    };

    const pointTwoFive = formatVisitNoteTranscript('Applied point two five ounces of Taurus SC around entry.');
    expect(pointTwoFive.payload.text).toBe('Applied point two five ounces of Taurus SC around entry.');
    expect(validateProductFill({
      products: [{ productId: 'p-taurus', amount: 0.25, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'point two five ounces of Taurus SC' }],
      unclear: [],
    }, ctx, pointTwoFive.payload.text).products[0].amount).toBe(0.25);

    const morningCompound = formatVisitNoteTranscript('Used Taurus SC this morning at two point five fluid ounces.');
    expect(morningCompound.payload.text).toBe('Used Taurus SC this morning at two point five fluid ounces.');
    expect(validateProductFill({
      products: [{ productId: 'p-taurus', amount: 2.5, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'Used Taurus SC this morning at two point five fluid ounces' }],
      unclear: [],
    }, ctx, morningCompound.payload.text).products[0].amount).toBe(2.5);

    const ratePeriod = formatVisitNoteTranscript('Used Taurus SC at 2 oz. per gallon.');
    expect(ratePeriod.payload.text).toBe('Used Taurus SC at 2 oz. per gallon.');
    expect(validateProductFill({
      products: [{ productId: 'p-taurus', amount: 2, unit: 'fl_oz', method: 'not_said', sameAsLast: false, heard: 'Used Taurus SC at 2 oz. per gallon' }],
      unclear: [],
    }, ctx, ratePeriod.payload.text).products[0].amount).toBeNull();

    const irrigationBreak = formatVisitNoteTranscript('Found a line break in the irrigation system near zone 2.');
    expect(irrigationBreak.payload.text).toBe('Found a line break in the irrigation system near zone 2.');
    expect(irrigationBreak.cleaned).toBe(false);

    const rateMorning = formatVisitNoteTranscript('Sprayed this morning at two gallons per acre.');
    expect(rateMorning.payload.text).toBe('Sprayed this morning at two gallons per acre.');
    expect(rateMorning.cleaned).toBe(false);

    const doseThenTime = formatVisitNoteTranscript('Applied at 2.5 oz. Returning at 2.');
    expect(doseThenTime.payload.suggestions).toBeUndefined();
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
