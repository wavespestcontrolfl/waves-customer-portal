/**
 * Hour math and renewal status for technician certificates (services/technician-certificates.js), and the certificate bells.
 * Sources: F.S. 482.111(4) and (10), 482.1562, 482.091(10). Synthetic data only.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { renewalHours, certificateStatus, hasCurrentOperatorCertificate, certificateView } = require('../services/technician-certificates');
const { technicianTrainingBlock } = require('../services/technician-training-dates');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const { dueReminders, alertSpec } = require('../services/technician-training-reminders')._private;

const operator = (over = {}) => ({ id: 'c1', kind: 'certified_operator', county: '', categories: ['GHP', 'L&O', 'Termite/WDO'], issued_on: null, expires_on: '2027-06-30', ...over });
const fertilizer = (over = {}) => ({ id: 'c2', kind: 'fertilizer', county: '', categories: [], issued_on: null, expires_on: '2028-03-15', ...over });
const course = (credit, hours, course_date = '2027-03-04') => ({ credit, hours: String(hours), course_date });

describe('operator hours: 2 core and 2 in each category, every year', () => {
  const full = [course('Core', 2), course('GHP', 2), course('L&O', 2), course('Termite/WDO', 2)];

  test('three categories need 8 hours', () => {
    expect(renewalHours(operator(), [])).toMatchObject({ missing: 8, met: false });
    expect(renewalHours(operator(), full)).toMatchObject({ missing: 0, met: true });
  });

  test('extra hours in one line never fill another', () => {
    const lopsided = [course('Core', 8), course('GHP', 2), course('L&O', 2)];
    expect(renewalHours(operator(), lopsided)).toMatchObject({ missing: 2, met: false });
  });

  test('hours from before this renewal year do not count, and the first day of it is after the last expiry', () => {
    const old = full.map((row) => ({ ...row, course_date: '2026-06-30' }));
    expect(renewalHours(operator(), old).missing).toBe(8);
    expect(renewalHours(operator(), old.map((row) => ({ ...row, course_date: '2026-07-01' }))).met).toBe(true);
  });

  test('a class taken late for the last renewal is not counted again for the next one', () => {
    const late = full.map((row) => ({ ...row, course_date: '2026-07-20' }));
    // Expired Jun 30 2026, class Jul 20, renewed Jul 25: the new certificate runs to Jun 30 2027.
    expect(renewalHours(operator({ expires_on: '2026-06-30' }), late).met).toBe(true);
    expect(renewalHours(operator({ issued_on: '2026-07-25' }), late)).toMatchObject({ countsAfter: '2026-07-25', missing: 8, met: false });
  });

  test('unknown categories or an unknown expiry are never "met"', () => {
    expect(renewalHours(operator({ categories: [] }), full)).toMatchObject({ needKnown: false, met: false });
    expect(renewalHours(operator({ expires_on: null }), full)).toBeNull();
  });
});

describe('fertilizer hours: 4 in 4 years, at least 2 on fertilizer', () => {
  test.each([
    ['2 core and 2 fertilizer', [course('Core', 2), course('Fertilizer', 2)], 0],
    ['4 fertilizer', [course('Fertilizer', 4)], 0],
    ['4 core only', [course('Core', 4)], 2],
    ['1 fertilizer', [course('Fertilizer', 1)], 3],
    ['category hours do not count', [course('L&O', 2), course('Fertilizer', 2)], 2],
    ['a class 5 years ago', [course('Fertilizer', 4, '2023-01-10')], 4],
    ['a class early in the 4 years', [course('Fertilizer', 4, '2024-04-01')], 0],
  ])('%s', (_label, courses, missing) => {
    expect(renewalHours(fertilizer(), courses)).toMatchObject({ missing, met: missing === 0 });
  });
});

describe('renewal status', () => {
  test.each([
    ['2027-04-30', 'active'], ['2027-05-01', 'due_soon'], ['2027-06-30', 'due_soon'], ['2027-07-01', 'expired'],
    // 60 days after Jun 30 is Aug 29: the statute, not the 180 days in the older rule text.
    ['2027-08-29', 'expired'], ['2027-08-30', 'new_exam_required'],
  ])('operator on %s is %s', (today, status) => expect(certificateStatus(operator(), today)).toBe(status));

  test('only an operator certificate turns into a new exam, and an unknown expiry has no status', () => {
    expect(certificateStatus(fertilizer(), '2029-01-01')).toBe('expired');
    expect(certificateStatus(operator({ expires_on: null }), '2027-01-01')).toBeNull();
    expect(certificateView(operator(), [], '2027-01-01').renewBy).toBe('2027-08-29');
  });
});

describe('a certified operator is exempt from the two class deadlines only', () => {
  const row = { hire_date: '2026-10-01', license_expiry: '2027-06-30', id_card_issued_on: '2026-10-20' };

  test('the ID card and the 5 field days stay', () => {
    const block = technicianTrainingBlock(row, [], '2026-11-15', { certifiedOperator: true });
    expect(block.classroom.status).toBe('exempt');
    expect(block.renewalTraining.status).toBe('exempt');
    expect(block.training.fiveDaysDone).toBe(false);
    expect(technicianTrainingBlock({ ...row, id_card_issued_on: null }, [], '2026-11-15', { certifiedOperator: true }).idCard.status).toBe('overdue');
  });

  test('an expired certificate or one with no expiry entered gives no exemption', () => {
    expect(hasCurrentOperatorCertificate([operator()], '2027-06-30')).toBe(true);
    expect(hasCurrentOperatorCertificate([operator()], '2027-07-01')).toBe(false);
    expect(hasCurrentOperatorCertificate([operator({ expires_on: null })], '2027-01-01')).toBe(false);
    expect(hasCurrentOperatorCertificate([fertilizer()], '2027-01-01')).toBe(false);
  });
});

describe('certificate bells', () => {
  const owner = { id: 't1', name: 'Test Owner', hire_date: null, license_expiry: '2027-06-30', id_card_issued_on: null };
  const stages = (certificates, today, courses = []) => dueReminders(owner, today, { certificates, courses }).map((r) => [r.deadline, r.stage]);
  const allHours = [course('Core', 2), course('GHP', 2), course('L&O', 2), course('Termite/WDO', 2)];

  test.each([
    ['2027-04-30', []], ['2027-05-01', [['certified_operator', 'd60']]], ['2027-05-31', [['certified_operator', 'd30']]],
    ['2027-07-01', [['certified_operator', 'overdue']]], ['2027-08-30', [['certified_operator', 'exam']]],
  ])('operator on %s, no hours logged', (today, expected) => expect(stages([operator()], today)).toEqual(expected));

  test('the 60-day bell is about missing hours: logged hours close it, the 30-day renewal bell still rings', () => {
    expect(stages([operator()], '2027-05-05', allHours)).toEqual([]);
    expect(stages([operator()], '2027-06-10', allHours)).toEqual([['certified_operator', 'd30']]);
  });

  test('a county card with no expiry entered, and inspection training, never ring', () => {
    const card = { id: 'c3', kind: 'county_fertilizer', county: 'Manatee', categories: [], expires_on: null };
    expect(stages([card, { ...card, id: 'c4', kind: 'wdo_training', county: '' }], '2027-06-10')).toEqual([]);
    expect(stages([{ ...card, expires_on: '2027-06-20' }], '2027-06-10')).toEqual([['county_fertilizer', 'd30']]);
  });

  test('the owner row (no hire date) gets no ID-card bell, and a certified operator gets no class bell', () => {
    expect(dueReminders(owner, '2027-06-10')).toEqual([]);
    const tech = { ...owner, hire_date: '2026-10-01', id_card_applied_on: '2026-10-05', id_card_issued_on: '2026-12-10' };
    expect(dueReminders(tech, '2027-06-10').map((r) => r.deadline)).toEqual(['classroom', 'renewal']);
    const certified = { certificates: [operator({ expires_on: '2028-01-31' })], courses: [] };
    expect(dueReminders(tech, '2027-06-10', certified)).toEqual([]);
  });

  test('every bell fits the notification rule, with a long name', () => {
    const certificates = [operator(), operator({ id: 'c5', categories: [] }), fertilizer({ expires_on: '2027-06-30' }), { id: 'c6', kind: 'county_fertilizer', county: 'Charlotte', categories: [], expires_on: '2027-06-30' }];
    const seen = [];
    for (const name of ['Maria Lopez', 'Maria Guadalupe Hernandez-Villanueva de la Cruz Montgomery']) {
      for (const today of ['2027-05-05', '2027-06-10', '2027-07-05', '2027-09-15']) {
        for (const reminder of dueReminders({ ...owner, name }, today, { certificates, courses: [] })) {
          const composed = composeAdminAlert(alertSpec({ ...owner, name }, reminder, today));
          expect(composed.headline.length).toBeLessThanOrEqual(60);
          expect(composed.why.length).toBeLessThanOrEqual(110);
          expect(composed.metadata.subject).toEqual({ type: 'check', id: reminder.cert.id });
          seen.push(composed.why);
        }
      }
    }
    expect(seen).toContain('It expires Jun 30; 8 course hours are still missing.');
    expect(seen).toContain('It expired Jun 30; after Aug 29 the state requires a new exam.');
    expect(seen).toContain('The Charlotte County fertilizer card expires Jun 30.');
  });
});
