'use strict';

/** Owner 2026-12-26: a WDO is 45 minutes for every home, and a service booked inside another visit adds its own minutes. */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { plannedWorkMinutes, placedVisitMinutes, newVisitMinutes } = require('../services/scheduling/planning-minutes');
const { standardLaborMinutesFor } = require('../services/job-costing');
const { workDuration, startCoVisitChain, advanceCoVisit } = require('../services/route-reorder-window-fit');
const { _internals: { buildPlacementTarget } } = require('../services/scheduling/arrival-route');

const saved = process.env.GATE_SCHEDULING_CAPACITY;
beforeEach(() => { process.env.GATE_SCHEDULING_CAPACITY = 'true'; });
afterAll(() => { if (saved === undefined) delete process.env.GATE_SCHEDULING_CAPACITY; else process.env.GATE_SCHEDULING_CAPACITY = saved; });

const visit = (service_type, { addOns = [], sizing = {}, ...extra } = {}) => ({
  service_type, is_recurring: true, window_start: '09:00', window_end: '10:00', estimated_duration_minutes: 60,
  property_sizing: { ...sizing, ...(addOns.length ? { addOnVisits: addOns.map((name) => ({ service_type: name, is_recurring: true, property_sizing: sizing })) } : {}) },
  ...extra,
});
const PEST = 'Quarterly Pest Control Service';
const TERMITE = 'Termite Bait Station Service';

describe('WDO inspection', () => {
  const WDO = 'WDO Inspection Service';

  test.each([
    ['no size', {}], ['a small home', { sizing: { homeSqFt: 1200 } }], ['a large home and attic', { sizing: { homeSqFt: 6000, atticSqFt: 4000 } }],
    ['a stored 90', { estimated_duration_minutes: 90, window_end: '10:30' }], ['a re-inspection', { is_callback: true }],
  ])('%s: 45 planned and 45 worked', (_case, extra) => {
    expect([plannedWorkMinutes(visit(WDO, extra)), standardLaborMinutesFor(visit(WDO, extra))]).toEqual([45, extra.is_callback ? expect.any(Number) : 45]);
  });

  test('spelled out, it is the same service', () => {
    expect(plannedWorkMinutes(visit('Wood-Destroying Organism Inspection'))).toBe(45);
  });

  test('being placed or booked online at 90, it still plans 45', () => {
    expect(placedVisitMinutes(visit(WDO, { estimated_duration_minutes: 90 }), 90)).toBe(45);
    expect(newVisitMinutes('wdo_inspection', 90)).toBe(45);
    const target = buildPlacementTarget({ target: visit(WDO, { estimated_duration_minutes: 90 }) }, '09:00', '10:30', 90);
    expect(workDuration(target)).toBe(45);
  });

  test('joined with another service under one name, it keeps the stored length', () => {
    expect(plannedWorkMinutes(visit(`Waves Assessment + ${WDO}`, { estimated_duration_minutes: 90 }))).toBe(90);
  });
});

describe('a service booked inside a visit', () => {
  test('adds the minutes of its own visit at that home', () => {
    const sizing = { groundSqFt: 4000, mosquitoSqFt: 15000 };
    const alone = [PEST, 'Seasonal Mosquito Control Service'].map((name) => plannedWorkMinutes(visit(name, { sizing })));
    expect(alone).toEqual([35, 38]);
    expect(plannedWorkMinutes(visit(PEST, { sizing, addOns: ['Seasonal Mosquito Control Service'] }))).toBe(73);
    expect(plannedWorkMinutes(visit(PEST, { addOns: [TERMITE] }))).toBe(60);
    expect(plannedWorkMinutes(visit(PEST, { addOns: ['WDO Inspection Service'] }))).toBe(75);
  });

  test.each([
    'Termite Bond Service (1-Year Term)', `Prior Unbilled Visit — ${PEST} (May 25, 2026)`, 'Rodent Bait Station Setup Fee Service',
    'WaveGuard Membership', 'WaveGuard Initial Setup Service', 'New Customer Pest Discount', 'Rodent Exclusion Service',
  ])('%s adds nothing', (name) => {
    expect(plannedWorkMinutes(visit(PEST, { addOns: [name] }))).toBe(30);
  });

  test('a stored length above the hour already holds the extra work', () => {
    expect(plannedWorkMinutes(visit(PEST, { addOns: [TERMITE], estimated_duration_minutes: 75 }))).toBe(75);
    expect(plannedWorkMinutes(visit(PEST, { addOns: [TERMITE, TERMITE], estimated_duration_minutes: 75 }))).toBe(75);
    expect(placedVisitMinutes(visit(PEST, { addOns: [TERMITE] }), 75)).toBeNull();
  });

  test('a misting visit keeps its combined 50, and one stored at the default adds its refill', () => {
    const misting = (estimated_duration_minutes) => plannedWorkMinutes(visit('Mosquito Misting Service Plan', { addOns: ['Mosquito Misting Refill'], estimated_duration_minutes }));
    expect([misting(50), misting(60), misting(30)]).toEqual([50, 50, 50]);
  });

  test('a visit plans the same being placed and once placed', () => {
    for (const addOns of [['Quarterly Rodent Bait Station Service'], [TERMITE, 'Seasonal Mosquito Control Service']]) {
      const row = visit(PEST, { addOns });
      const placed = buildPlacementTarget({ target: row }, '09:00', '10:00', 60);
      expect([placedVisitMinutes(row, 60), workDuration(placed)]).toEqual([plannedWorkMinutes(row), plannedWorkMinutes(row)]);
    }
  });

  test('at the hour it is already booked for, the added minutes do not count against it; at any other hour they do', () => {
    const target = visit(PEST, { addOns: [TERMITE], technician_id: 't1' });
    const minutes = (hour, day = '2027-01-26') => workDuration(buildPlacementTarget(
      { target, date: day, placedAt: { date: '2027-01-26', technicianId: 't1', windowStart: '09:00' } }, hour, `${hour.slice(0, 2)}:59`, 60));
    expect([minutes('09:00'), minutes('11:00'), minutes('09:00', '2027-01-27')]).toEqual([30, 60, 60]);
  });

  test('two separate bookings at one house still add up as before', () => {
    const [pest, termite] = [visit(PEST), visit(TERMITE)];
    expect(advanceCoVisit({ clock: 0, arrivalMin: 0, ...startCoVisitChain(pest) }, termite).coMerged).toBe(60);
  });

  test('planning off: no minutes from the table', () => {
    delete process.env.GATE_SCHEDULING_CAPACITY;
    expect(plannedWorkMinutes(visit(PEST, { addOns: [TERMITE] }))).toBeNull();
  });
});
