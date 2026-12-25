/**
 * The $75 same-day fee on the two dead rodent services (owner 2026-12-24): its own line, once, never discounted, never a
 * service, and never the only thing to pay.
 */
process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true';
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { SAME_DAY_FEE_KEY } = require('../services/pricing-engine/dead-rodent-lines');
const estimatePublic = require('../routes/estimate-public');

const HOME = { homeSqFt: 2000, lotSqFt: 9000, stories: 1, propertyType: 'single_family' };
const TODAY = '2026-12-24';
const quote = (deadAnimalRemoval, { services = {}, ...input } = {}) => generateEstimate({ ...HOME, ...input, services: { deadAnimalRemoval, ...services } });
const oneTimeTotal = (...args) => mapV1ToLegacyShape(quote(...args)).oneTime.total;
const feeRows = (result) => result.lineItems.filter((l) => l.service === SAME_DAY_FEE_KEY);

describe('price', () => {
  test.each([
    ['reachable', undefined, 199, 274], ['attic', undefined, 299, 374],
    ['reachable', 'light', 594, 669], ['attic', 'light', 694, 769],
  ])('%s, sanitation %s: $%i, or $%i the same day', (tier, sanitation, plain, sameDay) => {
    expect(oneTimeTotal({ tier, sanitation })).toBe(plain);
    expect(oneTimeTotal({ tier, sanitation, sameDayDate: TODAY })).toBe(sameDay);
    expect(feeRows(quote({ tier, sanitation, sameDayDate: TODAY }))).toEqual([expect.objectContaining({ price: 75, sameDayDate: TODAY })]);
    expect(feeRows(quote({ tier, sanitation }))).toEqual([]);
  });

  test('a percent discount leaves the fee whole: $594 less 10% plus $75 is $609.60', () => {
    expect(oneTimeTotal({ tier: 'reachable', sanitation: 'light', sameDayDate: TODAY }, { manualDiscount: { type: 'PERCENT', value: 10 } })).toBe(609.6);
  });

  test.each([['in_wall'], [undefined]])('a custom quote (%s) says the fee on its own line and has nothing to pay yet', (tier) => {
    const result = quote({ tier, sameDayDate: TODAY });
    expect(feeRows(result)).toEqual([]);
    expect(result.lineItems.filter((l) => Number(l.price) > 0)).toEqual([]);
    expect(result.lineItems[0]).toMatchObject({ quoteRequired: true, sameDayDate: TODAY, detail: expect.stringMatching(/plus the \$75 same-day fee/) });
  });

  test.each([['today'], [true], ['2026-13-40'], ['12/24/2026']])('refuses a day that is not a date: %s', (sameDayDate) => {
    expect(() => quote({ tier: 'attic', sameDayDate })).toThrow(/YYYY-MM-DD/);
  });
});

describe('a charge, never a service', () => {
  test('it has no service family and the booked time does not change', () => {
    const { normalizeOneTimeBreakdown } = estimatePublic;
    const { estimateVisitDurationSummary } = require('../services/pricing-engine/service-duration');
    const saved = (input) => ({ estimate_data: { result: mapV1ToLegacyShape(quote(input)) } });
    const minutes = (input) => estimateVisitDurationSummary(saved(input), { serviceMode: 'one_time' }).onSiteMinutes;
    expect(minutes({ tier: 'attic', sanitation: 'light', sameDayDate: TODAY })).toBe(minutes({ tier: 'attic', sanitation: 'light' }));
    const fee = normalizeOneTimeBreakdown(saved({ tier: 'attic', sameDayDate: TODAY }).estimate_data).items.find((i) => i.service === SAME_DAY_FEE_KEY);
    expect(fee).toMatchObject({ label: 'Same-Day Service Fee', sameDayDate: TODAY });
    expect(estimatePublic.serviceCategoryForOneTimeItem(fee)).toBeNull();
  });

  test('it never makes a visit, and the visit stays the removal', () => {
    const { resolveEstimateSlotProfile } = require('../services/estimate-slot-availability');
    const rows = resolveEstimateSlotProfile({ id: 'e1', estimate_data: { result: mapV1ToLegacyShape(quote({ tier: 'attic', sanitation: 'light', sameDayDate: TODAY })) } }, { serviceMode: 'one_time' }).services;
    expect(rows.map((r) => r.engineKey)).toEqual(['rodent_dead_animal_sanitation']);
  });
});

describe('booking the visit', () => {
  const { stampSameDayFee, splitSameDayFee, soldSameDayFee } = require('../services/same-day-fee');
  const estimate = (input) => ({ id: 'e1', estimate_data: { result: mapV1ToLegacyShape(quote(input)) } });
  const sold = estimate({ tier: 'reachable', sanitation: 'light', sameDayDate: TODAY });
  const stamp = (from, visitDate, serviceMode = 'one_time') => stampSameDayFee({ estimated_price: 669 }, { estimate: from, serviceMode, visitDate });

  test('the visit on that day keeps the full total and says how much is the fee', () => {
    expect(soldSameDayFee(sold)).toEqual({ amount: 75, date: TODAY });
    expect(stamp(sold, TODAY)).toEqual({ estimated_price: 669, same_day_fee: 75 });
    expect(stamp(sold, new Date(`${TODAY}T00:00:00`))).toEqual({ estimated_price: 669, same_day_fee: 75 });
  });

  test('another day is refused: never charged, and never taken off without a new estimate', () => {
    expect(() => stamp(sold, '2026-12-25')).toThrow(expect.objectContaining({ status: 409, code: 'SAME_DAY_FEE_OTHER_DAY', message: expect.stringMatching(/Thursday, December 24/) }));
  });

  test('an estimate without the fee, and a plan visit, are left as they were', () => {
    expect(stamp(estimate({ tier: 'attic' }), '2026-12-25')).toEqual({ estimated_price: 669 });
    expect(stamp(sold, '2026-12-25', 'recurring')).toEqual({ estimated_price: 669 });
  });

  test('the invoice line is split, to the cent, once', () => {
    const line = { client_id: 'v', description: 'Dead Rodent Removal & Sanitation', quantity: 1, unit_price: 609.6, amount: 609.6 };
    const split = splitSameDayFee([line], { amount: 75 });
    expect(split.map((l) => [l.description, l.amount])).toEqual([['Dead Rodent Removal & Sanitation', 534.6], ['Same-Day Service Fee', 75]]);
    expect(splitSameDayFee(split, { amount: 75 })).toBe(split);
    expect(splitSameDayFee([line], null)).toEqual([line]);
    expect(splitSameDayFee([{ ...line, unit_price: 74 }], { amount: 75 })).toHaveLength(1);
  });

  test('a customer is only offered that day, and a plan visit or an estimate without the fee keeps every day', () => {
    const { sameDayFeeDates } = require('../services/same-day-fee');
    expect(sameDayFeeDates(sold, 'one_time')).toEqual({ dateFrom: TODAY, dateTo: TODAY });
    expect(sameDayFeeDates(sold, 'recurring')).toEqual({});
    expect(sameDayFeeDates(estimate({ tier: 'attic' }), 'one_time')).toEqual({});
  });

  test('the office books the dead rodent visit on that day, or is told what to do; its other visits are left alone', () => {
    const { stampStaffSameDayFee } = require('../services/same-day-fee');
    const visit = (service_type, scheduled_date) => ({ service_type, scheduled_date, estimated_price: 669 });
    expect(stampStaffSameDayFee(visit('Dead Rodent Removal & Sanitation', TODAY), sold).same_day_fee).toBe(75);
    expect(() => stampStaffSameDayFee(visit('Dead Rodent Removal & Sanitation', '2026-12-25'), sold))
      .toThrow('This price includes a same-day fee for a visit on Thursday, December 24. To book another day, take the fee off the estimate first.');
    expect(stampStaffSameDayFee(visit('Pest Control', '2026-12-25'), sold)).toEqual(visit('Pest Control', '2026-12-25'));
    expect(stampStaffSameDayFee(visit('Dead Rodent Removal', '2026-12-25'), null)).toEqual(visit('Dead Rodent Removal', '2026-12-25'));
  });
});

describe('review round 1', () => {
  const sameDay = require('../services/same-day-fee');
  const { etDateString } = require('../utils/datetime-et');
  const selling = (sameDayDate) => ({ id: 'e9', estimate_data: { result: mapV1ToLegacyShape(quote({ tier: 'reachable', sanitation: 'light', sameDayDate })) } });

  test('approving after the day has passed is refused, even with no time picked; on the day it is not', () => {
    expect(sameDay.otherDayRefusal(selling('2026-01-05'), 'one_time')).toEqual({
      status: 409, body: { code: 'SAME_DAY_FEE_OTHER_DAY', error: expect.stringContaining('Monday, January 5') },
    });
    expect(sameDay.otherDayRefusal(selling(etDateString()), 'one_time')).toBeNull();
    expect(sameDay.otherDayRefusal(selling('2026-01-05'), 'recurring')).toBeNull();
    expect(sameDay.otherDayRefusal(selling(undefined), 'one_time')).toBeNull();
  });

  test('the accept route asks before it writes anything', () => {
    const src = require('node:fs').readFileSync(require.resolve('../routes/estimate-public'), 'utf8');
    expect(src).toMatch(/serviceMode: preflightServiceMode \}\);\n\s+if \(treatTodayMultiHourErr\) return res[\s\S]*const invoiceDraft = buildEstimateInvoiceModeDraft\(/);
  });

  test('the office books one visit at the full price, never the fee as a second service', () => {
    const items = selling(TODAY).estimate_data.result.oneTime;
    const rows = [...(items.items || []), ...(items.specItems || [])];
    const booked = sameDay.foldSameDayFee(rows).filter(require('../routes/admin-customers')._private.isSchedulableOneTimeEstimateLine);
    expect(booked.map((row) => [row.service, row.price])).toEqual([['rodent_dead_animal_sanitation', 669]]);
    expect(rows.find((row) => row.service === 'rodent_dead_animal_sanitation').price).toBe(594);
    const plain = [{ service: 'rodent_dead_animal_removal', price: 199 }];
    expect(sameDay.foldSameDayFee(plain)).toBe(plain);
  });

  test('the fee is flat: nobody can type over it or raise it', () => {
    const line = feeRows(quote({ tier: 'reachable', sameDayDate: TODAY }))[0];
    expect(line.priceOverridable).not.toBe(true);
    expect(line.priceRaisable).not.toBe(true);
  });
});

describe('review round 2', () => {
  const sameDay = require('../services/same-day-fee');
  const sold = { id: 'e9', estimate_data: { result: mapV1ToLegacyShape(quote({ tier: 'reachable', sanitation: 'light', sameDayDate: TODAY })) } };
  const visit = (service_type = 'Dead Rodent Removal & Sanitation') => ({ service_type, scheduled_date: TODAY, estimated_price: 669 });
  const PERCENT = { discountType: 'percentage', discountAmount: 10 };

  test('the office cannot put the job on another service as an add-on while the estimate sells the fee', () => {
    const pricing = { addonLines: [{ serviceName: 'Dead Rodent Removal' }] };
    expect(() => sameDay.stampStaffSameDayFee(visit('One-Time Pest Control'), sold, pricing)).toThrow(expect.objectContaining({ status: 409, code: 'SAME_DAY_FEE_MAIN_SERVICE' }));
    expect(sameDay.stampStaffSameDayFee(visit('One-Time Pest Control'), sold, { addonLines: [{ serviceName: 'Wasp Removal' }] })).not.toHaveProperty('same_day_fee');
    const plain = { id: 'e8', estimate_data: { result: mapV1ToLegacyShape(quote({ tier: 'reachable' })) } };
    expect(sameDay.stampStaffSameDayFee(visit('One-Time Pest Control'), plain, pricing)).not.toHaveProperty('same_day_fee');
  });

  test.each([['appointmentDiscount'], ['primaryDiscount']])('no booking discount can cut into the fee: %s', (slot) => {
    expect(() => sameDay.stampStaffSameDayFee(visit(), sold, { addonLines: [], [slot]: PERCENT })).toThrow(expect.objectContaining({ code: 'SAME_DAY_FEE_NO_DISCOUNT' }));
    expect(sameDay.stampStaffSameDayFee(visit(), sold, { addonLines: [], [slot]: null }).same_day_fee).toBe(75);
  });

  test('nor can a later edit, and an edit without a discount is not looked up', async () => {
    const reads = [];
    const db = (fee) => () => ({ where: () => ({ first: async (column) => { reads.push(column); return { same_day_fee: fee }; } }) });
    await expect(sameDay.refuseSameDayFeeEdit(db('75.00'), 'v1', PERCENT)).rejects.toMatchObject({ status: 409, code: 'SAME_DAY_FEE_NO_DISCOUNT' });
    await expect(sameDay.refuseSameDayFeeEdit(db(null), 'v1', PERCENT)).resolves.toBeUndefined();
    expect(reads).toHaveLength(2);
    await sameDay.refuseSameDayFeeEdit(db('75.00'), 'v1', { discountType: null, estimatedPrice: 669 });
    expect(reads).toHaveLength(2);
  });

  test('the office row is priced after the discount on the estimate, zero included', () => {
    const fee = { service: SAME_DAY_FEE_KEY, price: 75 };
    const work = { service: 'rodent_dead_animal_sanitation', price: 594, priceBeforeDiscount: 594 };
    expect(sameDay.foldSameDayFee([{ ...work, manualFinalOneTime: 534.6 }, fee])).toEqual([{ ...work, price: 609.6, manualFinalOneTime: 609.6, sameDayFee: 75 }]);
    expect(sameDay.foldSameDayFee([{ ...work, manualFinalOneTime: 0 }, fee])[0]).toMatchObject({ price: 75, manualFinalOneTime: 75 });
  });

  test('10% off the estimate: the office books $609.60, and the price before the discount is refused', () => {
    const result = mapV1ToLegacyShape(generateEstimate({ homeSqFt: 2000, lotSqFt: 9000, stories: 1, propertyType: 'single_family', manualDiscount: { type: 'PERCENT', value: 10 },
      services: { deadAnimalRemoval: { tier: 'reachable', sanitation: 'light', sameDayDate: TODAY } } }));
    const estimate = { id: 'e10', onetime_total: 609.6, estimate_data: { result } };
    const { scheduleLinesFromEstimate, indexServicesForSchedule } = require('../routes/admin-customers')._private;
    expect(scheduleLinesFromEstimate(estimate, indexServicesForSchedule([])).map((l) => [l.price, l.sameDayFee])).toEqual([[609.6, 75]]);
    expect(sameDay.stampStaffSameDayFee({ ...visit(), estimated_price: 609.6 }, estimate, { addonLines: [] }).same_day_fee).toBe(75);
    expect(() => sameDay.stampStaffSameDayFee(visit(), estimate, { addonLines: [] })).toThrow(expect.objectContaining({ status: 409 }));
  });

  test('a service the office renamed is still found by its catalog key', () => {
    const renamed = { ...visit('Critter Pickup'), scheduled_date: '2026-12-25' };
    expect(() => sameDay.stampStaffSameDayFee(renamed, sold, { primaryServiceKey: 'rodent_dead_animal_sanitation', addonLines: [] })).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => sameDay.stampStaffSameDayFee(visit('One-Time Pest Control'), sold, { primaryServiceKey: 'pest_one_time', addonLines: [{ serviceKey: 'rodent_dead_animal_removal', serviceName: 'Critter Pickup' }] }))
      .toThrow(expect.objectContaining({ code: 'SAME_DAY_FEE_MAIN_SERVICE' }));
  });

  test('a search for other dates offers nothing, and a wider one only the day', () => {
    const dates = (dateFrom, dateTo) => sameDay.sameDayFeeDates(sold, 'one_time', { dateFrom, dateTo });
    const tomorrow = dates('2026-12-25', '2026-12-25');
    expect(tomorrow.dateFrom > tomorrow.dateTo).toBe(true);
    const earlier = dates('2026-12-20', '2026-12-23');
    expect(earlier.dateFrom > earlier.dateTo).toBe(true);
    expect(dates('2026-12-20', '2026-12-30')).toEqual({ dateFrom: TODAY, dateTo: TODAY });
    expect(dates(undefined, undefined)).toEqual({ dateFrom: TODAY, dateTo: TODAY });
  });

  test('a move the database refuses is a 409 in our words, without the SQL', () => {
    const { errorHandler } = require('../middleware/errors');
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const words = 'This visit cannot move to another day yet: its unpaid invoice includes the same-day fee. The office has to correct the invoice first.';
    errorHandler(Object.assign(new Error(`update "scheduled_services" set "scheduled_date" = $1 - ${words}`), { code: 'WVFEE' }), { method: 'PUT', body: {} }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ error: words, code: 'SAME_DAY_FEE_MOVE_REFUSED' });
  });
});

describe('review round 3', () => {
  const sameDay = require('../services/same-day-fee');
  const mapped = (input) => mapV1ToLegacyShape(quote({ tier: 'reachable', sanitation: 'light', ...input }));
  const sold = { id: 'e3', estimate_data: { result: mapped({ sameDayDate: TODAY }) } };

  test('the office is offered one job at $669, from a saved estimate that lists its rows twice', () => {
    const { scheduleLinesFromEstimate, indexServicesForSchedule } = require('../routes/admin-customers')._private;
    const lines = scheduleLinesFromEstimate({ id: 'e3', onetime_total: 669, estimate_data: { result: mapped({ sameDayDate: TODAY }) } }, indexServicesForSchedule([]));
    expect(lines.map((line) => Number(line.price))).toEqual([669]);
  });

  test('a visit already on the schedule drops its older price and discounts for the accepted total', () => {
    const adopted = { primary_line_price: '594.00', line_discount_type: 'percentage', line_discount_dollars: '59.40', discount_id: null, service_type: 'Dead Rodent Removal' };
    const stamp = (estimate) => sameDay.stampSameDayFee({ estimated_price: 669 }, { estimate, serviceMode: 'one_time', visitDate: TODAY, adopted });
    expect(stamp(sold)).toEqual({ estimated_price: 669, primary_line_price: null, line_discount_type: null, line_discount_dollars: null, same_day_fee: 75 });
    expect(stamp({ id: 'e4', estimate_data: { result: mapped({}) } })).toEqual({ estimated_price: 669 });
    expect(require('fs').readFileSync(require.resolve('../routes/estimate-public'), 'utf8')).toMatch(/visitDate: lockedAdoptRow\.scheduled_date, adopted: lockedAdoptRow \}/);
  });

  test('work discounted to nothing leaves the fee as the fee, not as removal work', () => {
    expect(sameDay.splitSameDayFee([{ description: 'Dead Rodent Removal', quantity: 1, unit_price: 75 }], { amount: 75, total: 75 }))
      .toEqual([expect.objectContaining({ description: 'Dead Rodent Removal', unit_price: 0, amount: 0 }), expect.objectContaining({ description: 'Same-Day Service Fee', amount: 75, service_key: SAME_DAY_FEE_KEY })]);
  });

  test('a time on another day is refused before it is held, and the fee day is not', () => {
    expect(sameDay.otherDayRefusal(sold, 'one_time', '2026-12-25')).toMatchObject({ status: 409, body: { code: 'SAME_DAY_FEE_OTHER_DAY' } });
    expect(sameDay.otherDayRefusal(sold, 'one_time', TODAY)).toBeNull();
    expect(sameDay.otherDayRefusal(sold, 'recurring', '2026-12-25')).toBeNull();
    const route = require('fs').readFileSync(require.resolve('../routes/estimate-slots-public'), 'utf8');
    expect(route.match(/same-day-fee'\)\.otherDayRefusal\(/g)).toHaveLength(2);
  });

  test('Treat Today still sees one service, and the fee alone is none', () => {
    const { isSingleServiceTreatTodayEstimate } = require('../services/onsite-assessment-treat-today');
    expect(isSingleServiceTreatTodayEstimate(sold)).toBe(true);
    expect(isSingleServiceTreatTodayEstimate({ id: 'e5', estimate_data: { result: { oneTime: { items: [{ service: SAME_DAY_FEE_KEY, name: 'Same-Day Service Fee', price: 75 }] } } } })).toBe(false);
  });
});

describe('review round 4', () => {
  const sameDay = require('../services/same-day-fee');
  const sold = { id: 'e6', onetime_total: '669.00', estimate_data: { result: mapV1ToLegacyShape(quote({ tier: 'reachable', sanitation: 'light', sameDayDate: TODAY })) } };
  const visit = (change = {}) => ({ service_type: 'Dead Rodent Removal & Sanitation', scheduled_date: TODAY, estimated_price: 669, ...change });

  test('the office cannot book it as a repeating service, or turn it into one later', async () => {
    expect(() => sameDay.stampStaffSameDayFee(visit({ is_recurring: true }), sold)).toThrow(expect.objectContaining({ status: 409, code: 'SAME_DAY_FEE_ONE_VISIT' }));
    const db = (fee) => () => ({ where: () => ({ first: async () => ({ same_day_fee: fee }) }) });
    await expect(sameDay.refuseSameDayFeeEdit(db('75.00'), 'v1', { isRecurring: true })).rejects.toMatchObject({ status: 409, code: 'SAME_DAY_FEE_ONE_VISIT' });
    await expect(sameDay.refuseSameDayFeeEdit(db(null), 'v1', { isRecurring: true })).resolves.toBeUndefined();
  });

  test.each([[594], [199], [null]])('a booking sent with a price that does not hold the fee is refused: %s', (price) => {
    expect(() => sameDay.stampStaffSameDayFee(visit({ estimated_price: price }), sold, { primaryBase: price })).toThrow(expect.objectContaining({ status: 409, code: 'SAME_DAY_FEE_PRICE_CHANGED' }));
    expect(sameDay.stampStaffSameDayFee(visit(), sold, { primaryBase: 669 }).same_day_fee).toBe(75);
  });

  test('checkout at the visit takes no discount on a price that holds the fee, and still takes extra work', () => {
    const extra = [{ description: 'Trap', amount: 20 }];
    const off = [...extra, { description: 'Ten off', amount: -66.9 }];
    expect(() => sameDay.refuseCheckoutDiscount({ same_day_fee: '75.00' }, off)).toThrow(expect.objectContaining({ status: 409, code: 'SAME_DAY_FEE_NO_DISCOUNT' }));
    expect(sameDay.refuseCheckoutDiscount({ same_day_fee: '75.00' }, extra)).toBe(extra);
    expect(sameDay.refuseCheckoutDiscount({ same_day_fee: null }, off)).toBe(off);
    expect(require('fs').readFileSync(require.resolve('../routes/admin-schedule'), 'utf8')).toMatch(/refuseCheckoutDiscount\(svc, await buildValidatedCheckoutExtraLines\(/);
  });

  test('the invoice made at approval names the fee, so renaming the line keeps it the fee', () => {
    const { oneTimeList } = estimatePublic.acceptanceServiceLists({ result: { oneTime: { items: [
      { service: 'rodent_dead_animal_sanitation', name: 'Dead Rodent Removal & Sanitation', price: 594 }, { service: SAME_DAY_FEE_KEY, name: 'Same-Day Service Fee', price: 75 }] } } });
    const { lineItems } = estimatePublic.buildEstimateInvoiceModeDraft({ estimate: sold, estData: sold.estimate_data, treatAsOneTime: true, effectiveOneTimeTotal: 669, oneTimeList });
    expect(lineItems.map((line) => [line.unit_price, sameDay.isSameDayFeeLine({ ...line, description: 'Came today' })])).toEqual([[594, false], [75, true]]);
  });
});
