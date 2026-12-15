const { computePaycheck, floridaMinimumWageCentsFor, TAX_YEARS } = require('../services/payroll-calc');

const W4_SINGLE = { formYear: 2026, filingStatus: 'single', step2Checkbox: false };
const FULL_WEEK = { payDate: '2026-06-05', hourlyRate: '23.00', regularMinutes: '2400.00' };

function paycheck(overrides = {}) {
  return computePaycheck({ ...FULL_WEEK, w4: W4_SINGLE, ...overrides });
}

describe('computePaycheck: federal income tax', () => {
  // IRS Pub. 15-T (2026), WEEKLY wage bracket table for 2020-or-later W-4s,
  // read at the middle of each $10 row. The table rounds to whole dollars, so
  // the percentage method may differ by up to 50 cents.
  // Columns: MFJ standard, MFJ checkbox, HOH standard, HOH checkbox,
  // single standard, single checkbox.
  const BRACKET_ROWS = [
    [480, [0, 17, 2, 26, 17, 37]],
    [600, [0, 30, 14, 41, 30, 51]],
    [770, [15, 50, 31, 61, 50, 84]],
    [920, [30, 68, 48, 83, 68, 117]],
    [1050, [43, 84, 63, 112, 84, 146]],
    [1500, [96, 160, 117, 216, 160, 252]],
  ];
  const COLUMNS = [
    ['married_jointly', false], ['married_jointly', true],
    ['head_of_household', false], ['head_of_household', true],
    ['single', false], ['single', true],
  ];
  const cases = BRACKET_ROWS.flatMap(([wage, dollars]) => COLUMNS.map(([status, checkbox], i) => (
    [wage, status, checkbox, dollars[i]]
  )));

  test.each(cases)('$%i weekly, %s, Step 2 box %s → about $%i', (wage, status, checkbox, dollars) => {
    // $25.00 an hour for wage / 25 hours (in minutes): the $480 row at $12.00 an hour would sit under
    // the Florida minimum wage, and only the gross matters to the withholding table.
    const result = paycheck({
      hourlyRate: '25.00',
      regularMinutes: String((wage / 25) * 60),
      w4: { formYear: 2026, filingStatus: status, step2Checkbox: checkbox },
    });
    expect(result.grossPayCents).toBe(wage * 100);
    expect(Math.abs(result.federalIncomeTaxCents - dollars * 100)).toBeLessThanOrEqual(50);
  });

  // IRS Pub. 15-T (2027, rev. Dec 2, 2026), WEEKLY wage bracket table for 2020-or-later W-4s,
  // read at the middle of each $10 row ($480-$490 -> $485, ..., $1,500-$1,510 -> $1,505).
  // Columns: MFJ standard, MFJ checkbox, HOH standard, HOH checkbox, single standard, single checkbox.
  const BRACKET_ROWS_2027 = [
    [485, [0, 17, 1, 26, 17, 37]],
    [605, [0, 29, 13, 40, 29, 51]],
    [775, [14, 50, 30, 61, 50, 83]],
    [925, [29, 68, 46, 80, 68, 116]],
    [1055, [42, 83, 62, 109, 83, 144]],
    [1505, [94, 156, 116, 212, 156, 249]],
  ];
  const cases2027 = BRACKET_ROWS_2027.flatMap(([wage, dollars]) => COLUMNS.map(([status, checkbox], i) => (
    [wage, status, checkbox, dollars[i]]
  )));

  test.each(cases2027)('2027 final Pub. 15-T: $%i weekly, %s, Step 2 box %s → about $%i', (wage, status, checkbox, dollars) => {
    const result = computePaycheck({
      ...FULL_WEEK,
      payDate: '2027-01-15',
      hourlyRate: '25.00',
      regularMinutes: String((wage / 25) * 60),
      w4: { formYear: 2027, filingStatus: status, step2Checkbox: checkbox },
    });
    expect(result.grossPayCents).toBe(wage * 100);
    expect(Math.abs(result.federalIncomeTaxCents - dollars * 100)).toBeLessThanOrEqual(50);
  });

  test('the 2026 and 2027 schedules are Pub. 15-T\'s construction from the Rev. Proc. tax tables', () => {
    // Pub. 15-T builds its automated tables from the year's tax rate tables and standard deduction: the STANDARD
    // schedule starts its 10% band at the standard deduction less the Worksheet 1A line 1g amount; the Step 2
    // checkbox schedule uses half the standard deduction, half each band (rounded to the dollar, half up) and half
    // each base tax (to the cent). Inputs: Rev. Proc. 2025-32 (2026) and Rev. Proc. 2026-35 (2027). The rule
    // rebuilding every 2026 cell is the proof that the 2027 cells (built the same way) are right.
    const IN = {
      2026: { sd: { married_jointly: 32200, single: 16100, head_of_household: 24150 },
        br: { married_jointly: [[24800, 2480], [100800, 11600], [211400, 35932], [403550, 82048], [512450, 116896], [768700, 206583.50]],
              single: [[12400, 1240], [50400, 5800], [105700, 17966], [201775, 41024], [256225, 58448], [640600, 192979.25]],
              head_of_household: [[17700, 1770], [67450, 7740], [105700, 16155], [201750, 39207], [256200, 56631], [640600, 191171]] } },
      2027: { sd: { married_jointly: 33200, single: 16600, head_of_household: 24925 },
        br: { married_jointly: [[25600, 2560], [104050, 11974], [218250, 37098], [416650, 84714], [529100, 120698], [793650, 213290.50]],
              single: [[12800, 1280], [52025, 5987], [109125, 18549], [208325, 42357], [264550, 60349], [661375, 199237.75]],
              head_of_household: [[18250, 1825], [69650, 7993], [109100, 16672], [208300, 40480], [264550, 58480], [661350, 197360]] } },
    };
    const G = { married_jointly: 12900, single: 8600, head_of_household: 8600 };
    const RATES = [10, 12, 22, 24, 32, 35, 37];
    const dollarUp = (x) => Math.floor(x + 0.5);
    const centUp = (x) => Math.floor(x * 100 + 0.5) / 100;
    function tables(year) {
      const { sd, br } = IN[year]; const standard = {}; const step2Checkbox = {};
      for (const st of Object.keys(sd)) {
        const z = sd[st] - G[st];
        standard[st] = [[0, 0, 0], [z, 0, 10], ...br[st].map(([t, b], i) => [z + t, b, RATES[i + 1]])];
        const h = sd[st] / 2;
        step2Checkbox[st] = [[0, 0, 0], [dollarUp(h), 0, 10], ...br[st].map(([t, b], i) => [dollarUp(h + t / 2), centUp(b / 2), RATES[i + 1]])];
      }
      return { standard, step2Checkbox };
    }
    for (const year of [2026, 2027]) {
      const { standard, step2Checkbox } = TAX_YEARS[year];
      expect({ standard, step2Checkbox }).toEqual(tables(year));
      expect(TAX_YEARS[year].noCheckboxAdjustment).toEqual(G);
    }
  });

  test('2027: the Social Security wage base and the SIMPLE limits', () => {
    expect(TAX_YEARS[2027].socialSecurityWageBase).toBe(192300);
    expect(TAX_YEARS[2027].simpleDeferralLimitCents).toBe(1750000);
    expect(TAX_YEARS[2027].simpleCompensationCapCents).toBe(37500000);
  });

  test('2027: a $1,000 single week withholds by the 2027 table', () => {
    // 52,000 a year less the 8,600 line 1g amount = 43,400; 1,280 + 12% of (43,400 - 20,800) = 3,992; / 52 = 76.77.
    const result = computePaycheck({ ...FULL_WEEK, payDate: '2027-01-15', hourlyRate: '25.00', w4: { ...W4_SINGLE, formYear: 2027 } });
    expect(result.grossPayCents).toBe(100000);
    expect(result.federalIncomeTaxCents).toBe(7677);
  });

  test('every 2026 and 2027 schedule row continues the row before it (catches a mistyped table cell)', () => {
    // Column C of a row equals the previous row's C plus the previous rate on
    // the band. Two Step 2 checkbox thresholds are rounded halves in the IRS
    // table, so allow under a dollar.
    for (const schedules of [2026, 2027].flatMap((year) => [TAX_YEARS[year].standard, TAX_YEARS[year].step2Checkbox])) {
      for (const rows of Object.values(schedules)) {
        for (let i = 1; i < rows.length; i += 1) {
          const [prevAtLeast, prevTentative, prevPercent] = rows[i - 1];
          const [atLeast, tentative] = rows[i];
          const expected = prevTentative + ((atLeast - prevAtLeast) * prevPercent) / 100;
          expect(Math.abs(tentative - expected)).toBeLessThan(1);
        }
      }
    }
  });

  test('a single filer at 40 hours and $23 follows Worksheet 1A line by line', () => {
    const { federalIncomeTaxCents, withholdingWorksheet: w } = paycheck();
    expect(w.line1c).toBe(4784000); // $920 x 52
    expect(w.line1g).toBe(860000); // Step 2 box not checked, not MFJ
    expect(w.line1i).toBe(3924000);
    expect(w.line2h).toBe(6848); // ($1,240 + 12% of $19,340) / 52
    expect(federalIncomeTaxCents).toBe(6848);
  });

  test('Step 3 credits reduce it, never below zero, and Step 4(c) adds on top', () => {
    expect(paycheck({ w4: { ...W4_SINGLE, step3Amount: '2000' } }).federalIncomeTaxCents).toBe(3002);
    expect(paycheck({ w4: { ...W4_SINGLE, step3Amount: '2000', step4cExtraWithholding: '10' } })
      .federalIncomeTaxCents).toBe(4002);
    expect(paycheck({ w4: { ...W4_SINGLE, step3Amount: '5000' } }).federalIncomeTaxCents).toBe(0);
  });

  test('Step 4(a) other income raises it and Step 4(b) deductions lower it', () => {
    expect(paycheck({ w4: { ...W4_SINGLE, step4aOtherIncome: '5200' } }).federalIncomeTaxCents).toBe(8048);
    expect(paycheck({ w4: { ...W4_SINGLE, step4bDeductions: '5200' } }).federalIncomeTaxCents).toBe(5648);
  });

  test('married filing separately uses the single schedule', () => {
    expect(paycheck({ w4: { ...W4_SINGLE, filingStatus: 'married_separately' } }).federalIncomeTaxCents)
      .toBe(paycheck().federalIncomeTaxCents);
  });

  test('an exempt W-4 withholds no income tax but still owes Social Security and Medicare', () => {
    const result = paycheck({ w4: { ...W4_SINGLE, exempt: true } });
    expect(result.federalIncomeTaxCents).toBe(0);
    expect(result.socialSecurityEmployeeCents).toBe(5704);
    expect(result.medicareEmployeeCents).toBe(1334);
  });

  test('a check too small for its Step 4(c) extra withholds only what it covers', () => {
    const result = paycheck({ regularMinutes: '60', w4: { ...W4_SINGLE, step4cExtraWithholding: '50' } });
    expect(result.grossPayCents).toBe(2300);
    expect(result.federalIncomeTaxCents).toBe(2300 - 143 - 33);
    expect(result.federalIncomeTaxShortfallCents).toBe(5000 - (2300 - 143 - 33));
    expect(result.netPayCents).toBe(0);
  });
});

describe('computePaycheck: pay and payroll taxes', () => {
  test('a 40-hour week at $23 for a single filer, first paycheck of the year', () => {
    expect(paycheck()).toMatchObject({
      taxYear: 2026,
      payPeriodsPerYear: 52,
      grossPayCents: 92000,
      federalIncomeTaxCents: 6848,
      socialSecurityEmployeeCents: 5704,
      medicareEmployeeCents: 1334,
      additionalMedicareCents: 0,
      netPayCents: 78114,
      socialSecurityEmployerCents: 5704,
      medicareEmployerCents: 1334,
      futaCents: 552,
      floridaReemploymentCents: 2484,
    });
  });

  test('overtime pays time and a half and reports the extra half on its own', () => {
    const result = paycheck({ overtimeMinutes: '120.00' });
    expect(result.regularPayCents).toBe(92000);
    expect(result.overtimePayCents).toBe(6900);
    expect(result.overtimePremiumCents).toBe(2300);
    expect(result.grossPayCents).toBe(98900);
  });

  test('fractional minutes and cents round half up', () => {
    // $23.33 x 37 minutes = $14.3868...
    expect(paycheck({ hourlyRate: '23.33', regularMinutes: '37' }).grossPayCents).toBe(1439);
  });

  test('Social Security stops at the 2026 wage base inside the paycheck that crosses it', () => {
    const result = paycheck({ ytdGrossWages: '184000.00' });
    expect(result.taxableWages.socialSecurityCents).toBe(50000);
    expect(result.socialSecurityEmployeeCents).toBe(3100);
    expect(result.socialSecurityEmployerCents).toBe(3100);
    expect(result.medicareEmployeeCents).toBe(1334);
  });

  test('Additional Medicare applies only to wages over $200,000 for the year', () => {
    expect(paycheck({ ytdGrossWages: '199500.00' }).additionalMedicareCents).toBe(378);
    expect(paycheck({ ytdGrossWages: '250000.00' }).additionalMedicareCents).toBe(828);
  });

  test('FUTA and Florida reemployment tax stop at $7,000 of wages for the year', () => {
    const crossing = paycheck({ ytdGrossWages: '6500.00' });
    expect(crossing.taxableWages.futaCents).toBe(50000);
    expect(crossing.futaCents).toBe(300);
    expect(crossing.floridaReemploymentCents).toBe(1350);
    const past = paycheck({ ytdGrossWages: '7000.00' });
    expect(past.futaCents).toBe(0);
    expect(past.floridaReemploymentCents).toBe(0);
  });

  test('uses the Florida rate assigned to Waves when it is not the new-employer 2.7%', () => {
    expect(paycheck({ reemploymentRateBp: 100 }).floridaReemploymentCents).toBe(920);
  });

  test('returns the Florida rate it used, so the RT-6 figures never rebuild it from a rounded tax', () => {
    expect(paycheck().floridaReemploymentRateBp).toBe(270);
    expect(paycheck({ reemploymentRateBp: 100 }).floridaReemploymentRateBp).toBe(100);
  });
});

describe('computePaycheck: hourly pay at $25.00 an hour', () => {
  const AT_25 = { hourlyRate: '25.00' };

  test('39 hours is $975.00 with no overtime', () => {
    const result = paycheck({ ...AT_25, regularMinutes: '2340' });
    expect(result.regularPayCents).toBe(97500);
    expect(result.overtimePayCents).toBe(0);
    expect(result.grossPayCents).toBe(97500);
  });

  test('40 hours is $1,000.00 with no overtime', () => {
    const result = paycheck({ ...AT_25, regularMinutes: '2400' });
    expect(result.regularPayCents).toBe(100000);
    expect(result.overtimePayCents).toBe(0);
    expect(result.overtimePremiumCents).toBe(0);
    expect(result.grossPayCents).toBe(100000);
  });

  test('45 hours is 40 at $25.00 plus 5 at $37.50: gross $1,187.50, of which $62.50 is the half-time premium', () => {
    const result = paycheck({ ...AT_25, regularMinutes: '2400', overtimeMinutes: '300' });
    expect(result.regularPayCents).toBe(100000);
    expect(result.overtimePayCents).toBe(18750);
    expect(result.grossPayCents).toBe(118750);
    expect(result.overtimePremiumCents).toBe(6250);
  });

  test('a paycheck that crosses the 2026 Social Security wage base taxes only the $500.00 left under it', () => {
    // $184,500 base - $184,000 already paid = $500.00 of this $1,000.00 check; 6.2% of $500.00 = $31.00.
    const result = paycheck({ ...AT_25, regularMinutes: '2400', ytdGrossWages: '184000.00' });
    expect(result.grossPayCents).toBe(100000);
    expect(result.taxableWages.socialSecurityCents).toBe(50000);
    expect(result.socialSecurityEmployeeCents).toBe(3100);
  });
});

describe('Florida minimum wage floor (Fla. Const. art. X, s. 24)', () => {
  test('a rate under the floor on the pay date is refused with the floor and the date', () => {
    expect(() => paycheck({ payDate: '2026-10-09', hourlyRate: '14.99' }))
      .toThrow('Hourly rate $14.99 is below the Florida minimum wage of $15.00 on 2026-10-09');
  });

  test('the floor in force on the pay date decides: $14.50 clears the $14.00 floor before 30 Sep 2026', () => {
    expect(paycheck({ payDate: '2026-09-25', hourlyRate: '14.50' }).grossPayCents).toBe(58000);
    expect(paycheck({ payDate: '2026-09-29', hourlyRate: '14.00' }).grossPayCents).toBe(56000);
    expect(() => paycheck({ payDate: '2026-09-25', hourlyRate: '13.99' }))
      .toThrow('Hourly rate $13.99 is below the Florida minimum wage of $14.00 on 2026-09-25');
  });

  test('$15.00 is allowed from 30 Sep 2026, and $14.99 is not', () => {
    expect(paycheck({ payDate: '2026-09-30', hourlyRate: '15.00' }).grossPayCents).toBe(60000);
    expect(() => paycheck({ payDate: '2026-09-30', hourlyRate: '14.99' })).toThrow(/below the Florida minimum wage of \$15\.00/);
  });

  test('validates against workWeekEnd when provided so hours worked before Sept 30 and paid Oct 2 still clear the prior floor', () => {
    expect(paycheck({ payDate: '2026-10-02', workWeekEnd: '2026-09-27', hourlyRate: '14.50' }).grossPayCents).toBe(58000);
    expect(() => paycheck({ payDate: '2026-10-02', workWeekEnd: '2026-09-27', hourlyRate: '13.99' }))
      .toThrow('Hourly rate $13.99 is below the Florida minimum wage of $14.00 on 2026-09-27');
  });

  test('the table steps from $14.00 to $15.00 on 30 Sep 2026 and ends on 31 Dec 2027', () => {
    expect(floridaMinimumWageCentsFor('2025-09-30')).toBe(1400n);
    expect(floridaMinimumWageCentsFor('2026-09-29')).toBe(1400n);
    expect(floridaMinimumWageCentsFor('2026-09-30')).toBe(1500n);
    expect(floridaMinimumWageCentsFor('2027-12-31')).toBe(1500n);
  });

  test.each(['2025-09-29', '2028-01-01'])('a pay date of %s has no minimum wage on file', (day) => {
    expect(() => floridaMinimumWageCentsFor(day)).toThrow(`No Florida minimum wage on file for ${day} yet`);
  });
});

describe('computePaycheck: refuses to guess', () => {
  test.each([
    ['a pay date in a year without tables', { payDate: '2028-01-07' }, /No federal withholding tables for 2028/],
    ['an impossible pay date', { payDate: '2026-02-30' }, /real YYYY-MM-DD/],
    ['no pay rate', { hourlyRate: null }, /No pay rate set/],
    ['no W-4', { w4: null }, /No Form W-4 on file/],
    ['a 2019 W-4', { w4: { ...W4_SINGLE, formYear: 2019 } }, /2020 or later/],
    ['an unknown filing status', { w4: { ...W4_SINGLE, filingStatus: 'widowed' } }, /Unknown W-4 filing status/],
    ['negative minutes', { regularMinutes: '-5' }, /Regular minutes must be a non-negative number/],
    ['mistyped minutes', { regularMinutes: 'oops' }, /Regular minutes must be a non-negative number/],
    ['a mistyped rate', { hourlyRate: 'abc' }, /Hourly rate must be a non-negative number/],
    ['year-to-date wages that are not a number', { ytdGrossWages: Number.NaN }, /Year-to-date wages must be/],
    ['an infinite Step 4(c) amount', { w4: { ...W4_SINGLE, step4cExtraWithholding: Infinity } }, /W-4 Step 4\(c\) must be/],
    ['an unknown pay frequency', { payFrequency: 'daily' }, /Unknown pay frequency/],
  ])('%s', (_label, overrides, message) => {
    expect(() => paycheck(overrides)).toThrow(message);
  });
});

describe('computePaycheck: paid time off and holidays (GATE_PAYROLL_TIME_OFF)', () => {
  // 10 hours of paid time off at $21.00 and 8 hours of holiday: hours not worked,
  // paid at the straight rate. Minutes arrive like regularMinutes.
  const OFF = { hourlyRate: '21.00', regularMinutes: '1800.00' };

  test('pays time off and holiday at the straight rate and sums all four into gross', () => {
    const result = paycheck({ ...OFF, overtimeMinutes: '120.00', ptoMinutes: '600.00', holidayMinutes: '480.00' });
    expect(result.regularPayCents).toBe(63000);
    expect(result.overtimePayCents).toBe(6300);
    expect(result.ptoPayCents).toBe(21000);
    expect(result.holidayPayCents).toBe(16800);
    expect(result.grossPayCents).toBe(63000 + 6300 + 21000 + 16800);
  });

  test('time off never counts toward overtime: 40 h worked plus a 10 h holiday has no overtime pay', () => {
    const result = paycheck({ hourlyRate: '22.00', regularMinutes: '2400.00', overtimeMinutes: '0.00', holidayMinutes: '600.00' });
    expect(result.overtimePayCents).toBe(0);
    expect(result.overtimePremiumCents).toBe(0);
    expect(result.holidayPayCents).toBe(22000);
    expect(result.grossPayCents).toBe(88000 + 22000);
  });

  test('a week of time off alone is a paycheck', () => {
    const result = paycheck({ hourlyRate: '21.00', regularMinutes: '0.00', ptoMinutes: '2400.00' });
    expect(result.grossPayCents).toBe(84000);
    expect(result.ptoPayCents).toBe(84000);
  });

  test('rounds each line half-up to the cent like regular pay', () => {
    // 0.01 h (0.6 min = 60 hundredths) at $21.00 is 0.21 cents; 2.5 min at $21.00 is 87.5 cents.
    const result = paycheck({ hourlyRate: '21.00', regularMinutes: '0', ptoMinutes: '2.50', holidayMinutes: '0.60' });
    expect(result.ptoPayCents).toBe(88);
    expect(result.holidayPayCents).toBe(21);
  });

  test('taxes and withholding run on the full gross', () => {
    const withOff = paycheck({ ...OFF, ptoMinutes: '600.00', holidayMinutes: '480.00' });
    const asWorked = paycheck({ hourlyRate: '21.00', regularMinutes: '2880.00' });
    expect(withOff.grossPayCents).toBe(asWorked.grossPayCents);
    for (const key of ['federalIncomeTaxCents', 'socialSecurityEmployeeCents', 'medicareEmployeeCents', 'netPayCents', 'futaCents', 'floridaReemploymentCents']) {
      expect(withOff[key]).toBe(asWorked[key]);
    }
    expect(withOff.taxableWages).toEqual(asWorked.taxableWages);
    expect(withOff.withholdingWorksheet).toEqual(asWorked.withholdingWorksheet);
  });

  test('the $7,000 FUTA and RT-6 cap counts time off pay in the check', () => {
    // $6,800 paid: only $200 of this $840 check (all time off) is under the $7,000 base.
    const result = paycheck({ hourlyRate: '21.00', regularMinutes: '0.00', ptoMinutes: '2400.00', ytdGrossWages: '6800.00' });
    expect(result.taxableWages.futaCents).toBe(20000);
    expect(result.futaCents).toBe(120);
    expect(result.floridaReemploymentCents).toBe(540);
  });

  test('output is identical when neither figure is passed, and carries no time-off keys', () => {
    const plain = paycheck();
    expect(plain).not.toHaveProperty('ptoPayCents');
    expect(plain).not.toHaveProperty('holidayPayCents');
    expect(JSON.stringify(paycheck({ regularMinutes: '2400.00', overtimeMinutes: '0.00' }))).toBe(JSON.stringify(plain));
    // Passing zero is a caller that opted in: same numbers, two extra keys.
    const zero = paycheck({ ptoMinutes: 0, holidayMinutes: 0 });
    const { ptoPayCents, holidayPayCents, ...rest } = zero;
    expect([ptoPayCents, holidayPayCents]).toEqual([0, 0]);
    expect(rest).toEqual(plain);
  });

  test('a mistyped figure is refused, never read as zero', () => {
    expect(() => paycheck({ ptoMinutes: '-5' })).toThrow(/Paid time off minutes/);
    expect(() => paycheck({ holidayMinutes: 'abc' })).toThrow(/Holiday minutes/);
  });
});

describe('computePaycheck: minimum paid week (payroll-week-minimum.js)', () => {
  test('pays the minimum hours at the straight rate, in gross and taxed with it, never as overtime', () => {
    // 32 h worked + 8 h of minimum at $21.00: the same gross and taxes as 40 h worked, no overtime pay.
    const result = paycheck({ hourlyRate: '21.00', regularMinutes: '1920.00', ptoMinutes: 0, holidayMinutes: 0, minimumWeekMinutes: '480.00', minimumWeekTargetMinutes: '2400.00' });
    const asWorked = paycheck({ hourlyRate: '21.00', regularMinutes: '2400.00', ptoMinutes: 0, holidayMinutes: 0 });
    expect(result.minimumWeekPayCents).toBe(16800);
    expect(result.overtimePayCents).toBe(0);
    expect(result.grossPayCents).toBe(asWorked.grossPayCents);
    for (const key of ['federalIncomeTaxCents', 'socialSecurityEmployeeCents', 'medicareEmployeeCents', 'netPayCents', 'futaCents']) {
      expect(result[key]).toBe(asWorked[key]);
    }
  });

  test('never falls a cent short of the guarantee when each line rounds on its own', () => {
    // $22.33: 1.01 h worked + 1.01 h of paid time off + 37.98 h added. Priced line by line: 22.55 + 22.55 + 848.09 =
    // 893.19; 40 h x $22.33 = 893.20. The added line takes the cent.
    const result = paycheck({ hourlyRate: '22.33', regularMinutes: '60.60', ptoMinutes: '60.60', holidayMinutes: 0, minimumWeekMinutes: '2278.80', minimumWeekTargetMinutes: '2400.00' });
    expect(result.minimumWeekPayCents).toBe(84810);
    expect(result.regularPayCents + result.ptoPayCents + result.minimumWeekPayCents).toBe(89320);
  });

  test('pays the cent the lines round away when the hours on file meet the guarantee exactly', () => {
    // $22.33: 30.10 h + 0.53 h + 9.37 h = 40 h, priced line by line 672.13 + 11.83 + 209.23 = 893.19 < 893.20.
    const result = paycheck({ hourlyRate: '22.33', regularMinutes: '1806.00', ptoMinutes: '31.80', holidayMinutes: '562.20', minimumWeekMinutes: '0', minimumWeekTargetMinutes: '2400.00' });
    expect(result.minimumWeekPayCents).toBe(1);
    expect(result.grossPayCents).toBe(89320);
  });

  test('hours a payout paid out do not count toward the guarantee', () => {
    // 30 h worked + 50 h paid out at leaving + 10 h added: gross = 40 h + the 50 h payout.
    const result = paycheck({ hourlyRate: '21.00', regularMinutes: '1800.00', ptoMinutes: '3000.00', holidayMinutes: 0, minimumWeekMinutes: '600.00', minimumWeekTargetMinutes: '2400.00', minimumWeekPayoutMinutes: '3000.00' });
    expect(result.minimumWeekPayCents).toBe(21000);
    expect(result.grossPayCents).toBe(84000 + 105000);
  });

  test('carries no minimum key when the figure is not passed, and refuses a mistyped one', () => {
    expect(paycheck({ ptoMinutes: 0, holidayMinutes: 0 })).not.toHaveProperty('minimumWeekPayCents');
    expect(paycheck({ minimumWeekMinutes: 0, minimumWeekTargetMinutes: 0 }).minimumWeekPayCents).toBe(0);
    expect(() => paycheck({ minimumWeekMinutes: '-1', minimumWeekTargetMinutes: 0 })).toThrow(/Minimum week minutes/);
    expect(() => paycheck({ minimumWeekMinutes: '60' })).toThrow(/passed together/);
    expect(() => paycheck({ minimumWeekTargetMinutes: '2400' })).toThrow(/passed together/);
  });
});

describe('computePaycheck: holiday work premium (GATE_PAYROLL_TIME_OFF)', () => {
  test('adds the extra half of the hours worked on a holiday: 4 h at $22.00 adds $44.00', () => {
    const base = paycheck({ hourlyRate: '22.00', regularMinutes: '2400.00', ptoMinutes: 0, holidayMinutes: '600.00' });
    const result = paycheck({ hourlyRate: '22.00', regularMinutes: '2400.00', ptoMinutes: 0, holidayMinutes: '600.00', holidayWorkMinutes: '240.00' });
    expect(result.holidayWorkPremiumCents).toBe(4400);
    expect(result.grossPayCents).toBe(base.grossPayCents + 4400);
    // The worked hours and the holiday pay keep their own lines at the straight rate.
    expect(result.regularPayCents).toBe(base.regularPayCents);
    expect(result.holidayPayCents).toBe(base.holidayPayCents);
  });

  test('rounds the half to the cent, half up, in whole hundredths of a minute', () => {
    // $22.33 x 0.5 x 60.60 min / 60 = 11.2766...: 1128 cents.
    expect(paycheck({ hourlyRate: '22.33', ptoMinutes: 0, holidayMinutes: 0, holidayWorkMinutes: '60.60' }).holidayWorkPremiumCents).toBe(1128);
    // $22.33 x 0.5 x 1 h = 11.165 exactly: the half cent rounds up.
    expect(paycheck({ hourlyRate: '22.33', ptoMinutes: 0, holidayMinutes: 0, holidayWorkMinutes: '60' }).holidayWorkPremiumCents).toBe(1117);
    // $22.33 x 0.5 x 0.01 min: well under half a cent.
    expect(paycheck({ hourlyRate: '22.33', ptoMinutes: 0, holidayMinutes: 0, holidayWorkMinutes: '0.01' }).holidayWorkPremiumCents).toBe(0);
    // A ten hour day at $23.45 pays $117.25 extra.
    expect(paycheck({ hourlyRate: '23.45', ptoMinutes: 0, holidayMinutes: 0, holidayWorkMinutes: '600' }).holidayWorkPremiumCents).toBe(11725);
  });

  test('zero minutes pay nothing, no minutes passed carry no key, a mistyped figure is refused', () => {
    expect(paycheck({ ptoMinutes: 0, holidayMinutes: 0, holidayWorkMinutes: 0 }).holidayWorkPremiumCents).toBe(0);
    expect(paycheck({ ptoMinutes: 0, holidayMinutes: 0 })).not.toHaveProperty('holidayWorkPremiumCents');
    expect(paycheck({})).not.toHaveProperty('holidayWorkPremiumCents');
    expect(() => paycheck({ ptoMinutes: 0, holidayMinutes: 0, holidayWorkMinutes: '-1' })).toThrow(/Holiday work minutes/);
    expect(() => paycheck({ ptoMinutes: 0, holidayMinutes: 0, holidayWorkMinutes: 'abc' })).toThrow(/Holiday work minutes/);
  });

  test('is excluded from the regular rate and never credited against overtime: overtime pay does not move', () => {
    // 45 h worked, 8 of them on a holiday: 40 h regular, 5 h overtime at 1.5 times the straight rate. The premium is
    // paid on top, 29 USC 207(e)(6): overtime pay and its premium are those of the same week without it.
    const week = { hourlyRate: '22.00', regularMinutes: '2400.00', overtimeMinutes: '300.00', ptoMinutes: 0, holidayMinutes: '600.00' };
    const base = paycheck(week);
    const result = paycheck({ ...week, holidayWorkMinutes: '480.00' });
    expect(result.overtimePayCents).toBe(base.overtimePayCents);
    expect(result.overtimePremiumCents).toBe(base.overtimePremiumCents);
    expect(result.overtimePayCents).toBe(16500);
    expect(result.holidayWorkPremiumCents).toBe(8800);
    expect(result.grossPayCents).toBe(base.grossPayCents + 8800);
  });

  test('is taxed as wages with the rest of the gross', () => {
    const base = paycheck({ hourlyRate: '22.00', ptoMinutes: 0, holidayMinutes: 0 });
    const result = paycheck({ hourlyRate: '22.00', ptoMinutes: 0, holidayMinutes: 0, holidayWorkMinutes: '240.00' });
    expect(result.socialSecurityEmployeeCents).toBeGreaterThan(base.socialSecurityEmployeeCents);
    expect(result.medicareEmployeeCents).toBe(Math.round((base.grossPayCents + 4400) * 0.0145));
    expect(result.taxableWages.medicareCents).toBe(base.grossPayCents + 4400);
    expect(result.netPayCents).toBeGreaterThan(base.netPayCents);
  });
});

describe('computePaycheck: family employee (GATE_PAYROLL_FAMILY_EMPLOYEE)', () => {
  const stripExempt = ({ unemploymentExempt, ...rest }) => rest;

  test('an exempt check owes no FUTA or Florida tax and counts no unemployment wages; every other figure is unchanged', () => {
    const normal = paycheck({ ytdGrossWages: '1200.00' });
    const exempt = paycheck({ ytdGrossWages: '1200.00', unemploymentExempt: true });
    expect(exempt.unemploymentExempt).toBe(true);
    expect(exempt.futaCents).toBe(0);
    expect(exempt.floridaReemploymentCents).toBe(0);
    expect(exempt.taxableWages.futaCents).toBe(0);
    expect(exempt.taxableWages.floridaReemploymentCents).toBe(0);
    expect(normal.futaCents).toBeGreaterThan(0);
    // Everything but the two taxes and the two taxable wage lines equals the same check not exempt.
    const without = (check) => {
      const copy = { ...stripExempt(check), taxableWages: { ...check.taxableWages, futaCents: 0, floridaReemploymentCents: 0 } };
      copy.futaCents = 0;
      copy.floridaReemploymentCents = 0;
      return copy;
    };
    expect(without(exempt)).toEqual(without(normal));
  });

  test('exempt pay never uses up the $7,000 base: exempt pay earlier leaves the full base', () => {
    // ytdGrossWages (Social Security, Medicare) counts the earlier pay; ytdUnemploymentWages (the base) does not.
    const later = paycheck({ ytdGrossWages: '6500.00', ytdUnemploymentWages: '0.00', unemploymentExempt: false });
    expect(later.taxableWages.futaCents).toBe(92000);
    expect(later.futaCents).toBe(552);
    expect(later.floridaReemploymentCents).toBe(2484);
    // Without the new year-to-date the base is figured from all wages, as it always was.
    expect(paycheck({ ytdGrossWages: '6500.00', unemploymentExempt: false }).taxableWages.futaCents).toBe(50000);
    // Social Security still follows the gross year to date.
    expect(later.socialSecurityEmployeeCents).toBe(paycheck({ ytdGrossWages: '6500.00' }).socialSecurityEmployeeCents);
  });

  test('passing false changes nothing but the extra key; omitting both is byte for byte today', () => {
    const plain = paycheck({ ytdGrossWages: '6500.00' });
    expect(plain).not.toHaveProperty('unemploymentExempt');
    expect(JSON.stringify(paycheck({ ytdGrossWages: '6500.00', unemploymentExempt: undefined, ytdUnemploymentWages: undefined }))).toBe(JSON.stringify(plain));
    const off = paycheck({ ytdGrossWages: '6500.00', unemploymentExempt: false });
    expect(off.unemploymentExempt).toBe(false);
    expect(stripExempt(off)).toEqual(plain);
  });

  test('a mistyped year-to-date figure is refused', () => {
    expect(() => paycheck({ unemploymentExempt: false, ytdUnemploymentWages: '-1' })).toThrow(/Year-to-date unemployment wages/);
  });
});

describe('computePaycheck: SIMPLE IRA (employee deferral and Waves 2%)', () => {
  const plain = paycheck();
  // The same pay as a smaller check: $892.40 gross is the $920.00 check less a 3% deferral of $27.60.
  const smaller = paycheck({ hourlyRate: '22.31' });
  const THREE_PERCENT = { deferralBp: 300 };

  test('a percent deferral lowers income tax wages and withholding, never the Social Security, Medicare, FUTA or RT-6 wages', () => {
    const check = paycheck({ simple: THREE_PERCENT });
    expect(check.simpleDeferralCents).toBe(2760);
    expect(check.incomeTaxWagesCents).toBe(92000 - 2760);
    expect(check.simpleCompensationCents).toBe(92000);
    // Withholding is worked out on gross less the deferral: the same tax as a $892.40 check.
    expect(smaller.grossPayCents).toBe(89240);
    expect(check.withholdingWorksheet.line1a).toBe(89240);
    expect(check.federalIncomeTaxCents).toBe(smaller.federalIncomeTaxCents);
    expect(check.federalIncomeTaxCents).toBeLessThan(plain.federalIncomeTaxCents);
    // FICA, FUTA and RT-6 are the same as the check with no deferral.
    expect(check.taxableWages).toEqual(plain.taxableWages);
    expect(check.socialSecurityEmployeeCents).toBe(plain.socialSecurityEmployeeCents);
    expect(check.medicareEmployeeCents).toBe(plain.medicareEmployeeCents);
    expect(check.futaCents).toBe(plain.futaCents);
    expect(check.floridaReemploymentCents).toBe(plain.floridaReemploymentCents);
    expect(check.grossPayCents).toBe(plain.grossPayCents);
    // The deferral comes out of net pay after the taxes.
    expect(check.netPayCents).toBe(92000 - check.federalIncomeTaxCents - check.socialSecurityEmployeeCents
      - check.medicareEmployeeCents - check.additionalMedicareCents - 2760);
  });

  test('the percent rounds half up to the cent; a fixed amount is taken as typed', () => {
    // 0.5% of $1.00 is half a cent: rounds up to 1 cent.
    expect(paycheck({ hourlyRate: '15.00', regularMinutes: '4.00', simple: { deferralBp: 50 } }).simpleDeferralCents).toBe(1);
    expect(paycheck({ simple: { deferralCents: 5000 } }).simpleDeferralCents).toBe(5000);
  });

  test('the year stops at the limit across checks, and a participant with no deferral still has the 2%', () => {
    const wanted = { deferralCents: 50000 };
    expect(paycheck({ simple: { ...wanted, ytdDeferralCents: 1680000 } }).simpleDeferralCents).toBe(20000);
    expect(paycheck({ simple: { ...wanted, ytdDeferralCents: 1700000 } }).simpleDeferralCents).toBe(0);
    expect(paycheck({ simple: { ...wanted, ytdDeferralCents: 1700000 } }).netPayCents).toBe(plain.netPayCents);
    const none = paycheck({ simple: {} });
    expect(none.simpleDeferralCents).toBe(0);
    expect(none.simpleEmployerCents).toBe(1840);
    expect(none.netPayCents).toBe(plain.netPayCents);
    expect(none.federalIncomeTaxCents).toBe(plain.federalIncomeTaxCents);
  });

  test('a check never saves more than it pays after taxes, and taxes come first', () => {
    // $15.00 gross, $1.15 of Social Security and Medicare, no income tax at this pay level.
    const tiny = { hourlyRate: '15.00', regularMinutes: '60.00' };
    const small = paycheck({ ...tiny, simple: { deferralCents: 100000 } });
    expect(small.grossPayCents).toBe(1500);
    expect(small.simpleDeferralCents).toBe(1500 - small.socialSecurityEmployeeCents - small.medicareEmployeeCents);
    expect(small.netPayCents).toBe(0);
    // Extra Step 4(c) withholding is taken before the savings.
    const extra = paycheck({ ...tiny, w4: { ...W4_SINGLE, step4cExtraWithholding: '5' }, simple: { deferralCents: 100000 } });
    expect(extra.federalIncomeTaxCents).toBe(500);
    expect(extra.simpleDeferralCents).toBe(1500 - 500 - extra.socialSecurityEmployeeCents - extra.medicareEmployeeCents);
    expect(extra.netPayCents).toBe(0);
  });

  test('saving less raises the tax, so the savings are solved with the tax they leave: no tax shortfall (Codex pre-push P0)', () => {
    // $920 gross, $500 extra withholding, ask to save everything: the tax on what is left must still be paid in full.
    const w4 = { ...W4_SINGLE, step4cExtraWithholding: '500' };
    const check = paycheck({ w4, simple: { deferralBp: 10000 } });
    const fica = check.socialSecurityEmployeeCents + check.medicareEmployeeCents;
    expect(check.federalIncomeTaxShortfallCents).toBe(0);
    expect(check.federalIncomeTaxCents).toBeGreaterThanOrEqual(50000);
    expect(check.simpleDeferralCents + check.federalIncomeTaxCents + fica).toBeLessThanOrEqual(92000);
    // The largest amount that fits: one cent more would not be paid with its tax.
    expect(paycheck({ w4, simple: { deferralCents: check.simpleDeferralCents + 1 } }).simpleDeferralCents).toBe(check.simpleDeferralCents);
    const sameTax = paycheck({ w4, simple: { deferralCents: check.simpleDeferralCents } });
    expect(sameTax.federalIncomeTaxCents).toBe(check.federalIncomeTaxCents);
    expect(check.netPayCents).toBeGreaterThanOrEqual(0);
    expect(check.netPayCents).toBeLessThan(2);
  });

  test('the 2% is figured on compensation up to the yearly cap, counting the year to date', () => {
    expect(paycheck({ simple: {} }).simpleEmployerCents).toBe(1840);
    const nearCap = paycheck({ simple: { ytdCompensationCents: 35950000 } });
    expect(nearCap.simpleEmployerCents).toBe(1000);
    expect(paycheck({ simple: { ytdCompensationCents: 36000000 } }).simpleEmployerCents).toBe(0);
    // Pay at the limit still pays 2% only on the room left.
    expect(TAX_YEARS[2026].simpleCompensationCapCents).toBe(36000000);
    expect(TAX_YEARS[2026].simpleDeferralLimitCents).toBe(1700000);
  });

  test('the SIMPLE figures appear without pay lines; with pay lines the income tax wages still exclude the deferral', () => {
    const check = paycheck({ simple: THREE_PERCENT });
    expect(check).toHaveProperty('incomeTaxWagesCents');
    expect(check).not.toHaveProperty('qualifiedOvertimeCents');
    const withLines = paycheck({ simple: THREE_PERCENT, payLines: { commissionCents: 10000 }, flsaCovered: true });
    expect(withLines.grossPayCents).toBe(102000);
    expect(withLines.simpleDeferralCents).toBe(3060);
    expect(withLines.incomeTaxWagesCents).toBe(102000 - 3060);
    expect(withLines).toHaveProperty('qualifiedOvertimeCents');
  });

  test('tech rewards pay (season bonus, stay bonus, December gift) is taxable wages in gross; without it the output is today\'s', () => {
    const base = paycheck({ simple: undefined, payLines: { commissionCents: 10000 } });
    const rewards = paycheck({ simple: undefined, payLines: { commissionCents: 10000, techRewardsCents: 30000 } });
    expect(rewards.grossPayCents).toBe(base.grossPayCents + 30000);
    expect(rewards.techRewardsCents).toBe(30000);
    expect(rewards.incomeTaxWagesCents).toBe(base.incomeTaxWagesCents + 30000);
    expect(rewards.taxableWages.medicareCents).toBe(base.taxableWages.medicareCents + 30000);
    expect(rewards.medicareEmployeeCents).toBeGreaterThan(base.medicareEmployeeCents);
    // the key is absent when there is none (also a zero), so a check with no rewards keeps exactly its earlier keys
    expect(base).not.toHaveProperty('techRewardsCents');
    expect(paycheck({ simple: undefined, payLines: { commissionCents: 10000, techRewardsCents: 0 } })).toEqual(base);
    expect(() => paycheck({ simple: undefined, payLines: { techRewardsCents: -1 } })).toThrow(/Tech rewards/);
  });

  test('no SIMPLE input is byte for byte today; bad input is refused', () => {
    expect(JSON.stringify(paycheck({ simple: undefined }))).toBe(JSON.stringify(plain));
    expect(JSON.stringify(paycheck({ simple: null }))).toBe(JSON.stringify(plain));
    expect(plain).not.toHaveProperty('simpleDeferralCents');
    expect(() => paycheck({ simple: { deferralBp: 300, deferralCents: 100 } })).toThrow(/not both/);
    expect(() => paycheck({ simple: { deferralBp: 10001 } })).toThrow(/more than 100/);
    expect(() => paycheck({ simple: { deferralCents: -5 } })).toThrow(/SIMPLE IRA dollars/);
    expect(() => paycheck({ simple: { ytdDeferralCents: 'abc' } })).toThrow(/Year-to-date SIMPLE IRA savings/);
  });
});
