// Codex r17/r18/r19/r20/r22/r23/r24/r25 on #4786: the visit-edit retired-for-sale gate must see every
// line the save ADDS — catalog ids, a changed primary label, and the name of
// an ID-less add-on line (normalizeUpdateDetailsAddons keeps an unresolved
// serviceName and persists it by name alone) — and nothing the visit already
// carries, so a grandfathered visit is never re-checked.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return { ...actual, adminAuthenticate: (_req, _res, next) => next() };
});
jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn();
  return fn;
});
jest.mock('../sockets', () => ({ getIo: jest.fn(() => ({ to: jest.fn(() => ({ emit: jest.fn() })) })) }));

const { retiredGateInputsForVisitEdit, retiredSaleKeysVouchedByAcceptedEstimate, addonLineRecurrence } = require('../routes/admin-schedule')._test;

const RETIRED_ID = '11111111-2222-4333-8444-555555555555';
const LIVE_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const current = { customer_id: 'cust-1', service_id: LIVE_ID, service_type: 'Quarterly Pest Control' };

describe('retiredGateInputsForVisitEdit', () => {
  test('an ID-less add-on name new to the visit goes through the gate by name', () => {
    expect(retiredGateInputsForVisitEdit({
      current, currentAddons: [], postedServiceId: LIVE_ID,
      postedAddons: [{ serviceId: null, serviceName: 'Quarterly Tree & Shrub', recurringPattern: null }], serviceType: 'Quarterly Pest Control',
    })).toEqual({ serviceIds: [], serviceTypes: [{ label: 'Quarterly Tree & Shrub', recurrence: null }] });
    // An add-on line's own cadence rides with its name (codex r22).
    expect(retiredGateInputsForVisitEdit({
      current, currentAddons: [], postedServiceId: LIVE_ID,
      postedAddons: [{ serviceId: null, serviceName: 'Tree & Shrub Care', recurringPattern: 'quarterly', recurringIntervalDays: null }], serviceType: 'Quarterly Pest Control',
    })).toEqual({ serviceIds: [], serviceTypes: [{ label: 'Tree & Shrub Care', recurrence: { pattern: 'quarterly', intervalDays: null } }] });
  });

  test('a grandfathered visit that keeps its own lines is never re-checked', () => {
    expect(retiredGateInputsForVisitEdit({
      current: { ...current, is_recurring: true },
      currentAddons: [{ service_id: null, service_name: 'Quarterly Tree & Shrub', recurring_pattern: null }, { service_id: RETIRED_ID, service_name: 'Quarterly T&S', recurring_pattern: 'quarterly' }],
      postedServiceId: LIVE_ID,
      postedAddons: [{ serviceId: null, serviceName: 'quarterly tree & shrub ', recurringPattern: null }, { serviceId: RETIRED_ID, serviceName: 'Quarterly T&S', recurringPattern: 'quarterly' }],
      serviceType: ' quarterly pest control',
    })).toEqual({ serviceIds: [], serviceTypes: [] });
  });

  test('a second copy of an add-on already on the visit is an added line (codex r26)', () => {
    // One stored quarterly T&S add-on (id-backed) and one id-less name; the
    // save reposts each twice. The first copies are the visit's own lines,
    // the second copies are new sales — by id and by name.
    expect(retiredGateInputsForVisitEdit({
      current,
      currentAddons: [{ service_id: RETIRED_ID, service_name: 'Quarterly T&S', recurring_pattern: null }, { service_id: null, service_name: 'Quarterly Tree & Shrub', recurring_pattern: null }],
      postedServiceId: LIVE_ID,
      postedAddons: [
        { serviceId: RETIRED_ID, serviceName: 'Quarterly T&S', recurringPattern: null },
        { serviceId: RETIRED_ID, serviceName: 'Quarterly T&S', recurringPattern: null },
        { serviceId: null, serviceName: 'Quarterly Tree & Shrub', recurringPattern: null },
        { serviceId: null, serviceName: 'Quarterly Tree & Shrub', recurringPattern: 'quarterly', recurringIntervalDays: null },
      ],
      serviceType: 'Quarterly Pest Control',
    })).toEqual({
      serviceIds: [RETIRED_ID],
      // Every added line's label rides along, catalog-backed or not (codex r29).
      serviceTypes: [
        { label: 'Quarterly T&S', recurrence: null },
        { label: 'Quarterly Tree & Shrub', recurrence: { pattern: 'quarterly', intervalDays: null } },
      ],
    });
    // The primary line's own id is one occurrence: a posted add-on carrying
    // it is a move, a second one is added.
    expect(retiredGateInputsForVisitEdit({
      current: { ...current, service_id: RETIRED_ID }, currentAddons: [], postedServiceId: LIVE_ID,
      postedAddons: [{ serviceId: RETIRED_ID, serviceName: 'Quarterly T&S' }, { serviceId: RETIRED_ID, serviceName: 'Quarterly T&S' }],
      serviceType: 'Quarterly Pest Control',
    // The newly added primary id carries the (unchanged) primary label too (codex r30).
    })).toEqual({ serviceIds: [LIVE_ID, RETIRED_ID], serviceTypes: ['Quarterly Pest Control', { label: 'Quarterly T&S', recurrence: null }] });
    // A same-id posted primary takes the primary occurrence first, so the
    // stored add-on occurrence still covers the reposted add-on.
    expect(retiredGateInputsForVisitEdit({
      current: { ...current, service_id: RETIRED_ID }, currentAddons: [{ service_id: RETIRED_ID, service_name: 'Quarterly T&S' }], postedServiceId: RETIRED_ID,
      postedAddons: [{ serviceId: RETIRED_ID, serviceName: 'Quarterly T&S' }],
      serviceType: 'Quarterly Pest Control',
    })).toEqual({ serviceIds: [], serviceTypes: [] });
  });

  test('two stored copies of one add-on each pair with their own posted line for the cadence checks (codex r27)', () => {
    // A recurring every-60-days visit carries two Standard T&S add-ons on the
    // same catalog id: one one_time (listed first), one riding the parent.
    // The save keeps both and turns the parent quarterly: the riding copy is
    // the retained plan line and must reach the gate; the one_time copy must
    // not swallow it.
    const recurring = { ...current, is_recurring: true, service_type: 'Lawn Care', recurring_pattern: 'custom', recurring_interval_days: 60 };
    const stored = [
      { id: 'a1', service_id: LIVE_ID, service_name: 'Bi-Monthly Tree & Shrub Care', recurring_pattern: 'one_time', recurring_interval_days: null },
      { id: 'a2', service_id: LIVE_ID, service_name: 'Bi-Monthly Tree & Shrub Care', recurring_pattern: null, recurring_interval_days: null },
    ];
    const expected = { serviceIds: [LIVE_ID], serviceTypes: ['Lawn Care', { label: 'Bi-Monthly Tree & Shrub Care', recurrence: null }] };
    // Posted in stored order, no row ids: identity pairing in order.
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: stored, postedServiceId: null, serviceType: 'Lawn Care', plansRetainedLines: true,
      postedAddons: [
        { serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: 'one_time' },
        { serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: null },
      ],
    })).toEqual(expected);
    // Posted in the opposite order WITH row ids (the normalized rows carry the
    // stored id as submittedAddonId — codex r28): each line pairs with its own row.
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: stored, postedServiceId: null, serviceType: 'Lawn Care', plansRetainedLines: true,
      postedAddons: [
        { submittedAddonId: 'a2', serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: null },
        { submittedAddonId: 'a1', serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: 'one_time' },
      ],
    })).toEqual(expected);
    // Without a parent cadence change, repatterning only the riding copy to
    // quarterly is read against ITS stored row (null → quarterly), not the
    // one_time copy's.
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: stored, postedServiceId: LIVE_ID, serviceType: 'Lawn Care',
      postedAddons: [
        { submittedAddonId: 'a1', serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: 'one_time' },
        { submittedAddonId: 'a2', serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: 'quarterly' },
      ],
    })).toEqual({ serviceIds: [LIVE_ID], serviceTypes: [{ label: 'Bi-Monthly Tree & Shrub Care', recurrence: { pattern: 'quarterly', intervalDays: null } }] });
    // A posted line whose row id names a stored row of a DIFFERENT service is
    // a changed line: the new service is gated as added, never paired by id.
    expect(retiredGateInputsForVisitEdit({
      current, currentAddons: [{ id: 'a1', service_id: LIVE_ID, service_name: 'Bi-Monthly Tree & Shrub Care', recurring_pattern: null }],
      postedServiceId: LIVE_ID, serviceType: 'Quarterly Pest Control',
      postedAddons: [{ submittedAddonId: 'a1', serviceId: RETIRED_ID, serviceName: 'Quarterly T&S', recurringPattern: null }],
    })).toEqual({ serviceIds: [RETIRED_ID], serviceTypes: [{ label: 'Quarterly T&S', recurrence: null }] });
  });

  test('a newly added primary id carries the primary label, renamed or not (codex r30)', () => {
    // The live 6x row swapped in under an unchanged generic label with a
    // quarterly cadence: the label goes through so the route's own cadence
    // words make it the retired plan.
    const generic = { ...current, service_id: RETIRED_ID, service_type: 'Tree & Shrub', is_recurring: true, recurring_pattern: 'quarterly' };
    expect(retiredGateInputsForVisitEdit({
      current: generic, currentAddons: [], postedServiceId: LIVE_ID, postedAddons: null, serviceType: 'Tree & Shrub',
    })).toEqual({ serviceIds: [LIVE_ID], serviceTypes: ['Tree & Shrub'] });
    // No label posted: the stored one rides along.
    expect(retiredGateInputsForVisitEdit({
      current: generic, currentAddons: [], postedServiceId: LIVE_ID, postedAddons: null, serviceType: undefined,
    })).toEqual({ serviceIds: [LIVE_ID], serviceTypes: ['Tree & Shrub'] });
    // Renamed AND added: the label goes through once.
    expect(retiredGateInputsForVisitEdit({
      current: generic, currentAddons: [], postedServiceId: LIVE_ID, postedAddons: null, serviceType: 'Quarterly Trees & Shrubs',
    })).toEqual({ serviceIds: [LIVE_ID], serviceTypes: ['Quarterly Trees & Shrubs'] });
  });

  test('an added catalog-backed add-on reaches the gate by name + its own cadence too (codex r29)', () => {
    // The live 6x T&S row added with a quarterly pattern: its id is live, but
    // the label at that cadence is the retired plan — both go through.
    expect(retiredGateInputsForVisitEdit({
      current: { ...current, is_recurring: true, recurring_pattern: 'monthly' }, currentAddons: [], postedServiceId: LIVE_ID,
      postedAddons: [{ serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: 'quarterly', recurringIntervalDays: null }],
      serviceType: 'Quarterly Pest Control',
    })).toEqual({
      serviceIds: [LIVE_ID],
      serviceTypes: [{ label: 'Bi-Monthly Tree & Shrub Care', recurrence: { pattern: 'quarterly', intervalDays: null } }],
    });
  });

  test('added catalog ids and a changed primary label are gated too', () => {
    expect(retiredGateInputsForVisitEdit({
      current, currentAddons: [], postedServiceId: RETIRED_ID, postedAddons: [], serviceType: 'Quarterly Tree & Shrub Care',
    })).toEqual({ serviceIds: [RETIRED_ID], serviceTypes: ['Quarterly Tree & Shrub Care'] });
  });

  // codex r18/r20 P1: turning a one-off visit into a recurring one (or
  // changing the cadence of one that already recurs) sells its retained
  // lines as a plan, so they go through the gate as if added.
  test('activating recurrence gates the retained primary line and add-ons', () => {
    const oneOff = { ...current, service_id: RETIRED_ID, service_type: 'Quarterly Tree & Shrub Care' };
    expect(retiredGateInputsForVisitEdit({
      current: oneOff, currentAddons: [{ service_id: LIVE_ID, service_name: 'Quarterly Pest Control' }, { service_id: null, service_name: 'Mosquito add-on' }],
      postedServiceId: RETIRED_ID, postedAddons: null, serviceType: 'Quarterly Tree & Shrub Care', plansRetainedLines: true,
    })).toEqual({
      serviceIds: [RETIRED_ID, LIVE_ID],
      serviceTypes: ['Quarterly Tree & Shrub Care', { label: 'Quarterly Pest Control', recurrence: null }, { label: 'Mosquito add-on', recurrence: null }],
    });
    // Already recurring, or a save that does not post recurrence: nothing retained is re-checked.
    expect(retiredGateInputsForVisitEdit({
      current: oneOff, currentAddons: [], postedServiceId: RETIRED_ID, postedAddons: [], serviceType: 'Quarterly Tree & Shrub Care', plansRetainedLines: false,
    })).toEqual({ serviceIds: [], serviceTypes: [] });
  });

  // codex r19/r22 P1: on a visit that already recurs, a retained add-on
  // reposted with a different pattern than its stored one (one_time promoted
  // to the plan, or a plan pattern changed) is gated as if added — by id and
  // by name, carrying the NEW cadence.
  // codex r32: an id-only edit that moves a one_time (or own-cadence) add-on
  // to the primary line makes it ride the parent's recurrence — a new plan
  // line, gated by id and by the primary label.
  test('promoting a one_time add-on to the primary service gates it', () => {
    const recurring = { ...current, is_recurring: true };
    const promoted = retiredGateInputsForVisitEdit({
      current: recurring,
      currentAddons: [{ service_id: RETIRED_ID, service_name: 'Quarterly T&S', recurring_pattern: 'one_time', recurring_interval_days: null }],
      postedServiceId: RETIRED_ID, postedAddons: null, serviceType: undefined, plansRetainedLines: false,
    });
    expect(promoted.serviceIds).toEqual([RETIRED_ID]);
    expect(promoted.serviceTypes).toContain('Quarterly Pest Control');
    // An add-on that already rode the parent is not a new plan line when moved.
    expect(retiredGateInputsForVisitEdit({
      current: recurring,
      currentAddons: [{ service_id: RETIRED_ID, service_name: 'Quarterly T&S', recurring_pattern: null, recurring_interval_days: 90 }],
      postedServiceId: RETIRED_ID, postedAddons: null, serviceType: undefined, plansRetainedLines: false,
    })).toEqual({ serviceIds: [], serviceTypes: [] });
  });

  test('promoting a one_time add-on to a plan pattern gates it, by id or by name', () => {
    const recurring = { ...current, is_recurring: true };
    const stored = [
      { service_id: RETIRED_ID, service_name: 'Quarterly T&S', recurring_pattern: 'one_time' },
      { service_id: null, service_name: 'Quarterly Tree & Shrub', recurring_pattern: 'one_time' },
    ];
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: stored, postedServiceId: LIVE_ID, serviceType: 'Quarterly Pest Control',
      postedAddons: [
        { serviceId: RETIRED_ID, serviceName: 'Quarterly T&S', recurringPattern: null },
        { serviceId: null, serviceName: 'Quarterly Tree & Shrub', recurringPattern: 'quarterly' },
      ],
    })).toEqual({
      serviceIds: [RETIRED_ID],
      serviceTypes: [{ label: 'Quarterly T&S', recurrence: null }, { label: 'Quarterly Tree & Shrub', recurrence: { pattern: 'quarterly', intervalDays: null } }],
    });
    // A live 6x add-on reposted with a quarterly pattern: the id stays live,
    // but the name now carries the retired cadence (codex r22).
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: [{ service_id: LIVE_ID, service_name: 'Bi-Monthly Tree & Shrub Care', recurring_pattern: 'bimonthly' }], postedServiceId: LIVE_ID, serviceType: 'Quarterly Pest Control',
      postedAddons: [{ serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: 'quarterly' }],
    })).toEqual({ serviceIds: [LIVE_ID], serviceTypes: [{ label: 'Bi-Monthly Tree & Shrub Care', recurrence: { pattern: 'quarterly', intervalDays: null } }] });
    // Reposted still as one_time: unchanged, not gated.
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: stored, postedServiceId: LIVE_ID, serviceType: 'Quarterly Pest Control',
      postedAddons: [{ serviceId: RETIRED_ID, serviceName: 'Quarterly T&S', recurringPattern: 'one_time' }],
    })).toEqual({ serviceIds: [], serviceTypes: [] });
    // On a one-off parent the add-on's own pattern makes no plan; a stored
    // plan line reposted as-is is not a promotion either.
    expect(retiredGateInputsForVisitEdit({
      current: { ...current, is_recurring: false }, currentAddons: stored, postedServiceId: LIVE_ID, serviceType: 'Quarterly Pest Control',
      postedAddons: [{ serviceId: RETIRED_ID, serviceName: 'Quarterly T&S', recurringPattern: null }],
    })).toEqual({ serviceIds: [], serviceTypes: [] });
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: [{ service_id: RETIRED_ID, service_name: 'Quarterly T&S', recurring_pattern: null }], postedServiceId: LIVE_ID, serviceType: 'Quarterly Pest Control',
      postedAddons: [{ serviceId: RETIRED_ID, serviceName: 'Quarterly T&S', recurringPattern: null }],
    })).toEqual({ serviceIds: [], serviceTypes: [] });
  });

  // codex r23 P1: a live catalog-backed T&S add-on riding a parent whose
  // cadence just changed is the retired plan by name + cadence even though
  // its id stays live — its name reaches the gate with the cadence it will
  // run at (the reposted line's own, else the stored one; null rides the
  // parent, so the route's booking cadence applies).
  test('a cadence change on the parent gates every retained add-on name, catalog-backed or not', () => {
    const recurring = { ...current, is_recurring: true, service_type: 'Monthly Lawn Care', recurring_pattern: 'monthly' };
    const stored = [
      { service_id: LIVE_ID, service_name: 'Bi-Monthly Tree & Shrub Care', recurring_pattern: null, recurring_interval_days: null },
      { service_id: RETIRED_ID, service_name: 'Quarterly T&S', recurring_pattern: 'custom', recurring_interval_days: 90 },
    ];
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: stored, postedServiceId: null, postedAddons: null, serviceType: 'Monthly Lawn Care', plansRetainedLines: true,
    })).toEqual({
      serviceIds: [LIVE_ID, RETIRED_ID],
      serviceTypes: [
        'Monthly Lawn Care',
        { label: 'Bi-Monthly Tree & Shrub Care', recurrence: null },
        { label: 'Quarterly T&S', recurrence: { pattern: 'custom', intervalDays: 90 } },
      ],
    });
    // A reposted line's own cadence wins over the stored one.
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: stored, postedServiceId: null, serviceType: 'Monthly Lawn Care', plansRetainedLines: true,
      postedAddons: [{ serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: 'bimonthly' }],
    }).serviceTypes).toContainEqual({ label: 'Bi-Monthly Tree & Shrub Care', recurrence: { pattern: 'bimonthly', intervalDays: null } });
  });

  // codex r24: a retained add-on's interval change is a cadence change too,
  // and a one_time add-on never rides the parent's cadence.
  test('an add-on interval change is re-gated; a one_time add-on is skipped on a parent cadence change', () => {
    const recurring = { ...current, is_recurring: true, service_type: 'Monthly Lawn Care', recurring_pattern: 'monthly' };
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: [{ service_id: LIVE_ID, service_name: 'Bi-Monthly Tree & Shrub Care', recurring_pattern: 'custom', recurring_interval_days: 60 }],
      postedServiceId: null, serviceType: 'Monthly Lawn Care',
      postedAddons: [{ serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: 'custom', recurringIntervalDays: 90 }],
    })).toEqual({ serviceIds: [LIVE_ID], serviceTypes: [{ label: 'Bi-Monthly Tree & Shrub Care', recurrence: { pattern: 'custom', intervalDays: 90 } }] });
    // Same interval reposted: nothing to gate.
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: [{ service_id: LIVE_ID, service_name: 'Bi-Monthly Tree & Shrub Care', recurring_pattern: 'custom', recurring_interval_days: 60 }],
      postedServiceId: null, serviceType: 'Monthly Lawn Care',
      postedAddons: [{ serviceId: LIVE_ID, serviceName: 'Bi-Monthly Tree & Shrub Care', recurringPattern: 'custom', recurringIntervalDays: '60' }],
    })).toEqual({ serviceIds: [], serviceTypes: [] });
    // Parent cadence change: the one_time retired add-on stays out of the gate.
    expect(retiredGateInputsForVisitEdit({
      current: recurring, postedServiceId: null, serviceType: 'Monthly Lawn Care', plansRetainedLines: true,
      currentAddons: [
        { service_id: RETIRED_ID, service_name: 'Quarterly T&S', recurring_pattern: 'one_time', recurring_interval_days: null },
        { service_id: LIVE_ID, service_name: 'Bi-Monthly Tree & Shrub Care', recurring_pattern: null, recurring_interval_days: null },
      ],
      postedAddons: null,
    })).toEqual({ serviceIds: [LIVE_ID], serviceTypes: ['Monthly Lawn Care', { label: 'Bi-Monthly Tree & Shrub Care', recurrence: null }] });
  });

  // codex r25 P2: only lines that remain after the save are retained — an
  // explicit add-on replacement drops the stored lines it omits, and a
  // replaced primary service is not retained (the new id is gated as added).
  test('a parent cadence change gates only the lines that remain in the posted state', () => {
    const recurring = { ...current, is_recurring: true, service_type: 'Monthly Lawn Care', recurring_pattern: 'monthly' };
    const stored = [
      { service_id: LIVE_ID, service_name: 'Bi-Monthly Tree & Shrub Care', recurring_pattern: null, recurring_interval_days: null },
      { service_id: null, service_name: 'Mosquito add-on', recurring_pattern: null, recurring_interval_days: null },
    ];
    // Explicit replacement that removes the T&S add-on: it is not gated.
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: stored, postedServiceId: null, serviceType: 'Monthly Lawn Care', plansRetainedLines: true,
      postedAddons: [{ serviceId: null, serviceName: 'Mosquito add-on', recurringPattern: null }],
    })).toEqual({ serviceIds: [LIVE_ID], serviceTypes: ['Monthly Lawn Care', { label: 'Mosquito add-on', recurrence: null }] });
    // Explicit empty replacement: no add-on survives.
    expect(retiredGateInputsForVisitEdit({
      current: recurring, currentAddons: stored, postedServiceId: null, postedAddons: [], serviceType: 'Monthly Lawn Care', plansRetainedLines: true,
    })).toEqual({ serviceIds: [LIVE_ID], serviceTypes: ['Monthly Lawn Care'] });
    // Replaced primary: the old id and label are not retained; the new id is gated as added.
    expect(retiredGateInputsForVisitEdit({
      current: { ...recurring, service_id: LIVE_ID }, currentAddons: [], postedServiceId: RETIRED_ID, postedAddons: null,
      serviceType: 'Quarterly Tree & Shrub Care', plansRetainedLines: true,
    })).toEqual({ serviceIds: [RETIRED_ID], serviceTypes: ['Quarterly Tree & Shrub Care'] });
  });

  test('addonLineRecurrence reads a line\'s own pattern or interval, else null', () => {
    expect(addonLineRecurrence({ recurringPattern: 'quarterly' })).toEqual({ pattern: 'quarterly', intervalDays: null });
    expect(addonLineRecurrence({ recurringPattern: 'custom', recurringIntervalDays: '90' })).toEqual({ pattern: 'custom', intervalDays: 90 });
    expect(addonLineRecurrence({ recurringIntervalDays: 90 })).toEqual({ pattern: null, intervalDays: 90 });
    expect(addonLineRecurrence({ recurringPattern: null, recurringIntervalDays: null })).toBeNull();
    expect(addonLineRecurrence({ recurringPattern: ' ' })).toBeNull();
    expect(addonLineRecurrence(undefined)).toBeNull();
  });

  test('the route hands every posted add-on line, with the stored pattern, to the helper', () => {
    const source = require('fs').readFileSync(require.resolve('../routes/admin-schedule'), 'utf8');
    // null when the save posted no add-ons (every stored line stays); an array is an explicit replacement (codex r25).
    expect(source).toMatch(/const postedAddons = Array\.isArray\(replaceAddons\) \? replaceAddons\.filter\(Boolean\) : null;/);
    expect(source).toMatch(/current, currentAddons, postedServiceId: updates\.service_id, postedAddons, serviceType, plansRetainedLines,/);
    // Activation / cadence change is confirmed against the row's own flag and
    // stored pattern, never the posted values alone (codex r18/r20).
    expect(source).toMatch(/\.first\('customer_id', 'service_id', 'service_type', 'is_recurring', 'recurring_pattern', 'recurring_interval_days'\)/);
    // Stored row ids ride along so a posted line pairs with its own stored row (codex r27).
    expect(source).toMatch(/\.select\('id', 'service_id', 'service_name', 'recurring_pattern', 'recurring_interval_days'\)/);
    // normalizeUpdateDetailsAddons hands the gate the stored row id as submittedAddonId (codex r28).
    expect(source).toMatch(/submittedAddonId: a\.id \|\| null,/);
    expect(source).toMatch(/const rowIdOf = \(l\) => \(l\.submittedAddonId != null \? l\.submittedAddonId : l\.id\);/);
    // A changed interval is a cadence change too (codex r23).
    expect(source).toMatch(/const plansRetainedLines = recurrencePosted\s*&& \(!current\.is_recurring \|\| \(!!recurringPattern && recurringPattern !== current\.recurring_pattern\) \|\| intervalChanged\);/);
    expect(source).toMatch(/&& postedInterval !== Number\.parseInt\(current\.recurring_interval_days, 10\);/);
    // The posted cadence reaches the gate on both write paths (codex r20).
    const recurrenceArg = /recurrence: (?:recurrencePosted|isRecurring) \? \{ pattern: recurringPattern, intervalDays: recurringIntervalDays \} : null,/g;
    expect((source.match(recurrenceArg) || []).length).toBe(2);
    // POST / hands each add-on name its own cadence (codex r22).
    expect(source).toMatch(/recurrence: addonLineRecurrence\(\{ recurringPattern: a\?\.recurringPattern \|\| a\?\.cadence, recurringIntervalDays: a\?\.recurringIntervalDays \?\? a\?\.intervalDays \}\),/);
  });
});

// codex r18 P1: "Mark Won, then book" — an ACCEPTED linked quote that carries
// the retired plan is grandfathering evidence on POST / (every acceptance
// path refuses that plan for a new sale, so an accepted one predates the
// retirement or belongs to the customer already on it); an open quote is not.
describe('retiredSaleKeysVouchedByAcceptedEstimate', () => {
  const quarterly = { recurring: { services: [{ name: 'Quarterly Tree & Shrub Care Service', serviceKey: 'tree_shrub_quarterly', visitsPerYear: 4 }] } };
  const bimonthly = { recurring: { services: [{ name: 'Bi-Monthly Tree & Shrub Care Service', serviceKey: 'tree_shrub_program', visitsPerYear: 6 }] } };

  test('an accepted quote on the retired cadence vouches for the retired row (object or JSON estimate_data)', () => {
    expect([...retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: quarterly })]).toEqual(['tree_shrub_quarterly']);
    expect([...retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: JSON.stringify(quarterly) })]).toEqual(['tree_shrub_quarterly']);
  });

  test('a German roach cleanout quote, sent or accepted, still books as sold; the Cockroach Treatment vouches for nothing', () => {
    const quote = (row) => ({ result: { oneTime: { items: [], specItems: [row] } } });
    for (const row of [{ service: 'german_roach', name: 'German Roach Cleanout Service — 2 Visit Program', price: 350 }, { service: 'german_roach', name: 'Commercial German Roach Cleanout', price: 650, isCommercial: true },
      { name: 'German Roach Cleanout Service — 3 Visit Program', price: 450 }]) { // saved before rows carried a key
      for (const status of ['sent', 'accepted']) expect([...retiredSaleKeysVouchedByAcceptedEstimate({ status, estimate_data: quote(row) })]).toEqual(['german_roach']);
    }
    expect(retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: quote({ service: 'pest_initial_roach', name: 'Cockroach Treatment Service', price: 350 }) }).size).toBe(0);
  });

  test.each([
    ['tick_control', { service: 'tick_control', price: 149 }],
    ['area_addon_hardscape_weed', { service: 'area_addon', addOnKey: 'hardscape_weed', price: 119 }],
    ['lawn_care_one_time', { service: 'one_time_lawn', price: 115 }],
    // Off sale again while GATE_BED_WEEDS is off.
    ['area_addon_bed_pre_emergent', { service: 'area_addon', addOnKey: 'bed_pre_emergent', price: 99 }],
  ])('a quote for %s, off the list since 2026-12-27, still books as sold', (key, row) => {
    for (const status of ['sent', 'accepted']) expect([...retiredSaleKeysVouchedByAcceptedEstimate({ status, estimate_data: { result: { oneTime: { items: [row] } } } })]).toEqual([key]);
  });

  test('a sent quote for Web Sweep or a trap-only plan still books that one, and only that one', () => {
    const gate = jest.replaceProperty(process, 'env', { ...process.env, GATE_AREA_ADDONS: 'true' });
    const { generateEstimate } = require('../services/pricing-engine');
    const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
    const vouchedBy = (services) => {
      const engineResult = generateEstimate({ homeSqFt: 2000, lotSqFt: 9000, stories: 1, propertyType: 'single_family', services });
      return [{ result: mapV1ToLegacyShape(engineResult) }, { engineResult }].map((estimate_data) => [...retiredSaleKeysVouchedByAcceptedEstimate({ status: 'sent', estimate_data })]);
    };
    expect(vouchedBy({ trapOnlyRetainer: { plan: 'plus', billing: 'monthly' } })).toEqual([['trap_only_retainer_plus'], ['trap_only_retainer_plus']]);
    expect(vouchedBy({ areaAddOns: [{ key: 'web_sweep' }] })).toEqual([['area_addon_web_sweep'], ['area_addon_web_sweep']]);
    expect(vouchedBy({ rodentWireMesh: { meshLinearFeet: 40 }, rodentBirdBoxes: { birdBoxQuantity: 2 } }).map((keys) => keys.sort())).toEqual([['rodent_bird_box', 'rodent_wire_mesh'], ['rodent_bird_box', 'rodent_wire_mesh']]);
    expect(vouchedBy({ rodentTrapping: {} })).toEqual([[], []]);
    gate.restore();
  });

  test('top dressing, which Waves does not do, is never vouched for', () => {
    expect(retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: { result: { oneTime: { items: [{ service: 'top_dressing', price: 300 }] } } } }).size).toBe(0);
  });

  test('only the retired row the quote actually carries is vouched for (codex r22)', () => {
    // A legacy 12x Premium quote is retired too, but was never sold as tree_shrub_quarterly.
    const premium = { recurring: { services: [{ name: 'Tree & Shrub Premium', visitsPerYear: 12 }] } };
    expect(retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: premium }).size).toBe(0);
    // Light / 4x evidence in any of the row's identity fields vouches.
    for (const svc of [
      { name: 'Tree & Shrub Care', serviceKey: 'tree_shrub_quarterly' },
      { name: 'Tree & Shrub Care', visitsPerYear: 4 },
      { name: 'Tree & Shrub Care', frequency: 'quarterly' },
      { name: 'Tree & Shrub Care', tier: 'light' },
      { name: 'Ornamental Care (Light)' },
    ]) {
      expect([...retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: { recurring: { services: [svc] } } })]).toEqual(['tree_shrub_quarterly']);
    }
    // A quarterly row of another family never vouches for the T&S plan.
    expect(retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: { recurring: { services: [{ name: 'Quarterly Pest Control', visitsPerYear: 4 }] } } }).size).toBe(0);
    // Accepted retired 4x/6x lawn quotes vouch only for their own retired lawn key (never T&S, never active 9x/12x lawn).
    expect([...retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: { recurring: { services: [{ name: 'Lawn Care', visitsPerYear: 4 }] } } })]).toEqual(['lawn_care_quarterly']);
    expect([...retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: { recurring: { services: [{ name: 'Lawn Care', frequency: 'bimonthly' }] } } })]).toEqual(['lawn_care_recurring']);
    expect(retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: { recurring: { services: [{ name: 'Lawn Care', visitsPerYear: 9 }] } } }).size).toBe(0);
  });

  test('an open office 4x quote vouches for the quarterly row its visits use; a keyless or mixed row does not', () => {
    const open = (svc) => retiredSaleKeysVouchedByAcceptedEstimate({ status: 'sent', estimate_data: { recurring: { services: [{ name: 'Tree & Shrub', service: 'tree_shrub', ...svc }] } } });
    expect([...open({ visitsPerYear: 4, tier: 'four_x' })]).toEqual(['tree_shrub_quarterly']);
    expect(open({ visitsPerYear: 4 }).size).toBe(0);
    expect(open({ visitsPerYear: 4, tier: 'light' }).size).toBe(0);
    expect(open({ visitsPerYear: 6, tier: 'four_x' }).size).toBe(0);
  });

  test('an open quote, a current-cadence quote, or no quote vouches for nothing', () => {
    expect(retiredSaleKeysVouchedByAcceptedEstimate({ status: 'sent', estimate_data: quarterly }).size).toBe(0);
    expect(retiredSaleKeysVouchedByAcceptedEstimate({ status: 'viewed', estimate_data: quarterly }).size).toBe(0);
    expect(retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: bimonthly }).size).toBe(0);
    expect(retiredSaleKeysVouchedByAcceptedEstimate({ status: 'accepted', estimate_data: '{not json' }).size).toBe(0);
    expect(retiredSaleKeysVouchedByAcceptedEstimate(null).size).toBe(0);
  });

  test('POST / runs the gate after the linked estimate is loaded and filters the vouched rows', () => {
    const source = require('fs').readFileSync(require.resolve('../routes/admin-schedule'), 'utf8');
    const load = source.indexOf("linkedEstimate = await db('estimates')");
    const gate = source.indexOf('const vouchedByQuote = retiredSaleKeysVouchedByAcceptedEstimate(linkedEstimate);');
    expect(load).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(load);
    expect(source).toMatch(/\}\)\)\.filter\(\(r\) => !vouchedByQuote\.has\(r\.service_key\)\);/);
    // Still before the first write: the booking transaction opens later.
    expect(gate).toBeLessThan(source.indexOf('db.transaction', gate));
  });
});
