// Profile-enrichment writer — gate codes/pets/notes from extraction into
// property_preferences + internal_notes, admin-edit-preserving.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const { enrichFromCall, _test } = require('../services/call-profile-enrichment');
const { extractCodes, appendWithProvenance } = _test;
// The preference write runs under the customer advisory lock inside a
// transaction; the mock hands the same builder factory back as trx.
db.transaction = jest.fn(async (work) => work(Object.assign((table) => db(table), { raw: jest.fn() })));

describe('extractCodes (conservative keyword+digits only)', () => {
  test('pulls explicit gate/lockbox/garage codes', () => {
    expect(extractCodes('The front gate code is 4545, use the main entrance')).toMatchObject({ property_gate_code: '4545' });
    expect(extractCodes('Yard gate code: 4545')).toMatchObject({ property_gate_code: '4545', neighborhood_gate_code: null });
    expect(extractCodes('lockbox code: 6214 on the door')).toMatchObject({ lockbox_code: '6214' });
    expect(extractCodes('garage is 88991')).toMatchObject({ garage_code: '88991' });
    expect(extractCodes('community entrance code is 1234')).toMatchObject({ neighborhood_gate_code: '1234' });
  });

  test('reads every code label the extraction prompt asks for, from one short note line', () => {
    const line = 'Gate code: 4545 | Community gate code: 1234 | Garage code: 8899 | Lockbox code: 6214 | Access: tenant John';
    const { buildExtractionPrompt } = require('../services/prompts/call-extraction-v1');
    const prompt = buildExtractionPrompt('Agent: hi', '+19415550100', '2026-12-22', {});
    for (const label of ['Yard gate code: 4545', 'Community gate code: 1234', 'Garage code: 8899', 'Lockbox code: 6214']) {
      expect(prompt).toContain(`"${label}"`);
    }
    expect(extractCodes(line)).toEqual({
      property_gate_code: '4545', neighborhood_gate_code: '1234', garage_code: '8899', lockbox_code: '6214',
    });
    expect(extractCodes('Community gate code: 1234').property_gate_code).toBeNull();
  });

  test('a gate with no other word is the neighborhood\'s gate, never the yard\'s', () => {
    expect(extractCodes('Access: TJ on site | Gate code: 5566')).toMatchObject({ property_gate_code: null, neighborhood_gate_code: '5566' });
    expect(extractCodes('the gate is 5566')).toMatchObject({ property_gate_code: null, neighborhood_gate_code: '5566' });
    for (const own of ['Home', 'House', 'Private', 'Fence', 'Side', 'Driveway']) {
      expect(extractCodes(`${own} gate code: 4545`)).toMatchObject({ property_gate_code: '4545', neighborhood_gate_code: null });
    }
    // Beside a different community code, the plain gate is the home's own, in either order.
    expect(extractCodes('Community gate code: 1234 | Gate code: 4545')).toMatchObject({ property_gate_code: '4545', neighborhood_gate_code: '1234' });
  });

  test('never invents codes from bare numbers', () => {
    const out = extractCodes('house number 4545 on Main St, call me at 941-555-0100');
    expect(Object.values(out).every((v) => v === null)).toBe(true);
  });
});

describe('appendWithProvenance', () => {
  test('appends with a dated tag and preserves existing text', () => {
    const out = appendWithProvenance('Admin note: side gate sticks', 'dogs in back yard', '2026-07-10T01:00:00Z');
    expect(out).toContain('Admin note: side gate sticks');
    // 01:00 UTC on July 10 is 9 PM Eastern on July 9: the tag is the Eastern day.
    expect(out).toContain('[call 2026-07-09] dogs in back yard');
  });

  test('idempotent on reprocess (same addition not duplicated)', () => {
    const once = appendWithProvenance(null, 'gate code 4545', '2026-07-10');
    const twice = appendWithProvenance(once, 'gate code 4545', '2026-07-11');
    expect(twice).toBe(once);
  });
});

describe('enrichFromCall', () => {
  test('fills only empty structured fields; admin values survive', async () => {
    const updates = [];
    db.mockImplementation((table) => {
      const builder = {
        where: () => builder,
        forUpdate: () => builder,
        limit: () => builder,
        select: async () => [],
        first: async () => (table === 'property_preferences'
          ? { customer_id: 'c1', property_gate_code: '9999', lockbox_code: null, access_notes: null, pet_details: null }
          : { internal_notes: null, phone: '+19415550100' }),
        update: async (u) => { updates.push({ table, u }); return 1; },
        insert: async () => {},
      };
      return builder;
    });
    await enrichFromCall({
      customerId: 'c1',
      callerPhone: '+19415550100',
      extraction: { property: { access_notes: 'front gate code is 4545 and lockbox 6214' } },
      callCreatedAt: '2026-07-10T01:00:00Z',
    });
    const prefUpdate = updates.find((x) => x.table === 'property_preferences');
    expect(prefUpdate.u.property_gate_code).toBeUndefined(); // admin's 9999 preserved
    expect(prefUpdate.u.lockbox_code).toBe('6214');          // empty field filled
    expect(prefUpdate.u.access_notes).toContain('[call 2026-07-09]'); // the Eastern day of 01:00 UTC July 10
  });

  test('creates the preferences row when none exists', async () => {
    const inserts = [];
    db.mockImplementation((table) => {
      const builder = {
        where: () => builder,
        forUpdate: () => builder,
        limit: () => builder,
        select: async () => [],
        first: async () => (table === 'customers' ? { id: 'c1', phone: '+19415550100' } : null),
        insert: async (row) => { inserts.push({ table, row }); },
        update: async () => 1,
      };
      return builder;
    });
    const res = await enrichFromCall({
      customerId: 'c1',
      callerPhone: '+19415550100',
      extraction: { property: { access_notes: 'garage code is 1122', pets_on_property: { details: 'two dogs in yard' } } },
    });
    expect(res.applied).toContain('property_preferences_created');
    expect(inserts[0].row.garage_code).toBe('1122');
    expect(inserts[0].row.pet_details).toBe('two dogs in yard');
  });

  test('a write failure never throws out of the call path', async () => {
    db.mockImplementation(() => ({ where() { return this; }, forUpdate() { return this; }, first: async () => { throw new Error('boom'); } }));
    const res = await enrichFromCall({ customerId: 'c1', callerPhone: '+19415550100', extraction: { property: { access_notes: 'gate code is 4545' } } });
    expect(res.applied).toEqual([]);
  });
});

describe('caller-ID primary-phone verification', () => {
  // A customer resolved from a SPOKEN callback number: the account's phones are
  // given by `phones`; the property_preferences row is empty.
  function setup(phones = {}) {
    const writes = [];
    db.mockImplementation((table) => {
      const builder = {
        where: () => builder,
        forUpdate: () => builder,
        limit: () => builder,
        select: async () => [],
        first: async () => (table === 'customers'
          ? { id: 'c1', internal_notes: null, phone: '+19415550100', ...phones }
          : { customer_id: 'c1', property_gate_code: null, access_notes: null, pet_details: null }),
        update: async (u) => { writes.push({ table, op: 'update', u }); return 1; },
        insert: async (u) => { writes.push({ table, op: 'insert', u }); },
      };
      return builder;
    });
    return writes;
  }
  const extraction = { property: { access_notes: 'front gate code is 4545', pets_on_property: { details: 'two dogs' } } };

  test('caller ID not on file: no code and no access notes; pets still written', async () => {
    const writes = setup();
    const res = await enrichFromCall({ customerId: 'c1', extraction, callerPhone: '+19415559999' });
    const pref = writes.find((w) => w.table === 'property_preferences');
    expect(pref.u.property_gate_code).toBeUndefined();
    expect(pref.u.access_notes).toBeUndefined();
    expect(pref.u.pet_details).toContain('two dogs');
    expect(res.applied).not.toContain('property_gate_code');
  });

  test('no caller ID at all (withheld): codes and notes skipped', async () => {
    const writes = setup();
    await enrichFromCall({ customerId: 'c1', extraction: { property: { access_notes: 'front gate code is 4545' } }, callerPhone: null });
    expect(writes).toEqual([]);
  });

  test('caller ID is the primary phone (any format): codes and notes written', async () => {
    const writes = setup();
    await enrichFromCall({ customerId: 'c1', extraction, callerPhone: '(941) 555-0100' });
    const pref = writes.find((w) => w.table === 'property_preferences');
    expect(pref.u.property_gate_code).toBe('4545');
    expect(pref.u.access_notes).toContain('front gate code is 4545');
  });

  test('caller ID is only a service-contact phone (maybe filed by this same call): skipped', async () => {
    const writes = setup({ service_contact_phone: '+19415550177' });
    await enrichFromCall({ customerId: 'c1', extraction: { property: { access_notes: 'front gate code is 4545' } }, callerPhone: '+19415550177' });
    expect(writes).toEqual([]);
  });
});

describe('provider note on internal_notes', () => {
  // Runs enrichFromCall against a customer with empty notes; returns the note written, or null.
  async function noteFor({ extraction, legacy = null, existing = null }) {
    const updates = [];
    db.mockImplementation((table) => {
      const builder = {
        where: () => builder,
        forUpdate: () => builder,
        limit: () => builder,
        select: async () => [],
        first: async () => ({ internal_notes: existing }),
        update: async (u) => { updates.push({ table, u }); return 1; },
        insert: async () => {},
      };
      return builder;
    });
    await enrichFromCall({ customerId: 'c1', extraction, legacy, callCreatedAt: '2026-10-08T21:46:00Z' });
    const write = updates.find((x) => x.table === 'customers');
    return write ? write.u.internal_notes : existing;
  }

  describe('append-only: a provider this day\'s line already names is not named again', () => {
    test('a reprocess under the new label adds no second statement and rewrites nothing', async () => {
      const existing = 'Staff: gate sticks\n[call 2026-10-08] Referred by: a neighbor | Switching from: Acme Pest';
      const note = await noteFor({
        existing,
        extraction: { customer_history: { status: 'former_lapsed', competitor_name: 'Acme Pest' } },
        legacy: { referred_by: 'a neighbor' },
      });
      expect(note).toBe(existing);
    });

    test('two calls on one day naming one provider: the first call\'s line stands', async () => {
      const existing = '[call 2026-10-08] Switching from: Acme Pest';
      const note = await noteFor({ existing, extraction: { customer_history: { status: 'new_customer', competitor_name: 'Acme Pest' } } });
      expect(note).toBe(existing);
    });

    test('a V2 null removes nothing an earlier pass wrote', async () => {
      const existing = '[call 2026-10-08] Switching from: Sample Home Inspections';
      const note = await noteFor({
        existing,
        extraction: { customer_history: { status: 'new_customer', competitor_name: null } },
        legacy: { competitor_name: 'Sample Home Inspections' },
      });
      expect(note).toBe(existing);
    });

    test('a different provider the same day, or the same provider another day, is added', async () => {
      const sameDay = await noteFor({
        existing: '[call 2026-10-08] Switching from: Beta Lawn',
        extraction: { customer_history: { status: 'new_customer', competitor_name: 'Acme Pest' } },
      });
      expect(sameDay).toBe('[call 2026-10-08] Switching from: Beta Lawn\n[call 2026-10-08] Other provider named: Acme Pest');
      const otherDay = await noteFor({
        existing: '[call 2026-09-01] Switching from: Acme Pest',
        extraction: { customer_history: { status: 'new_customer', competitor_name: 'Acme Pest' } },
      });
      expect(otherDay).toBe('[call 2026-09-01] Switching from: Acme Pest\n[call 2026-10-08] Other provider named: Acme Pest');
    });
  });

  test('a caller leaving a provider reads "Switching from"', async () => {
    const note = await noteFor({ extraction: { customer_history: { status: 'switching_from_competitor', competitor_name: 'Acme Pest' } } });
    expect(note).toBe('[call 2026-10-08] Switching from: Acme Pest');
  });

  test('a provider only used before or compared is named without a switch claim', async () => {
    const note = await noteFor({ extraction: { customer_history: { status: 'new_customer', competitor_name: 'Acme Pest' } } });
    expect(note).toBe('[call 2026-10-08] Other provider named: Acme Pest');
    expect(note).not.toMatch(/Switching from/);
  });

  test('a V2 null is not refilled from the legacy extraction (home inspector on a realtor call)', async () => {
    const note = await noteFor({
      extraction: { customer_history: { status: 'new_customer', competitor_name: null } },
      legacy: { competitor_name: 'Sample Home Inspections' },
    });
    expect(note).toBeNull();
  });

  test('a V2 history block with the field omitted is not refilled either', async () => {
    const note = await noteFor({
      extraction: { customer_history: { status: 'unknown' } },
      legacy: { competitor_name: 'Sample Home Inspections' },
    });
    expect(note).toBeNull();
  });

  test('no V2 history block: the legacy name is kept, with no switch claim', async () => {
    const note = await noteFor({ extraction: { property: {} }, legacy: { competitor_name: 'Acme Pest' } });
    expect(note).toBe('[call 2026-10-08] Other provider named: Acme Pest');
  });
});

describe('the dated tag on a note line', () => {
  const { callDayTag, providerAlreadyNoted } = _test;

  test('a Date (what the pipeline passes) prints the Eastern day, never "Thu Oct 08"', () => {
    expect(callDayTag(new Date('2026-10-08T21:46:00Z'))).toBe('[call 2026-10-08]');
    expect(appendWithProvenance(null, 'dogs in back yard', new Date('2026-10-08T21:46:00Z'))).toBe('[call 2026-10-08] dogs in back yard');
  });

  test('an evening call keeps its Eastern day, not the next UTC day', () => {
    expect(callDayTag(new Date('2026-10-09T01:30:00Z'))).toBe('[call 2026-10-08]');
    expect(callDayTag('2026-10-09T01:30:00Z')).toBe('[call 2026-10-08]');
  });

  test('a plain day is kept as given; an unreadable value falls back to its first ten characters', () => {
    expect(callDayTag('2026-10-08')).toBe('[call 2026-10-08]');
    expect(callDayTag('not a date at all')).toBe('[call not a date]');
  });

  test('a provider on a line written under the old tag is still seen as already noted', () => {
    const when = new Date('2026-10-08T21:46:00Z');
    const oldLine = `[call ${String(when).slice(0, 10)}] Switching from: Acme Pest`;
    expect(oldLine.startsWith('[call Thu Oct 08]')).toBe(true);
    expect(providerAlreadyNoted(oldLine, when, 'Acme Pest')).toBe(true);
    expect(providerAlreadyNoted('[call 2026-10-08] Other provider named: Acme Pest', when, 'Acme Pest')).toBe(true);
    expect(providerAlreadyNoted('[call 2026-10-07] Switching from: Acme Pest', when, 'Acme Pest')).toBe(false);
  });
});

// Household safety facts (extraction schema 1.30.0): kids/elderly at home, areas not to spray, a
// chemical sensitivity. They land on fields the visit brief already shows, append-only.
describe('household safety facts', () => {
  const { safetyFactsFrom, safetyUpdates } = _test;
  const DAY = '2026-11-02T15:00:00Z';

  function setupRow(row, { phone = '+19415550100' } = {}) {
    const writes = [];
    db.mockImplementation((table) => {
      const builder = {
        where: () => builder,
        forUpdate: () => builder,
        limit: () => builder,
        select: async () => [],
        first: async () => {
          if (table === 'property_preferences') return row;
          return table === 'customers' && phone ? { phone } : null;
        },
        update: async (u) => { writes.push({ table, op: 'update', u }); return 1; },
        insert: async (u) => { writes.push({ table, op: 'insert', u }); },
      };
      return builder;
    });
    return writes;
  }

  test('no stated fact means no facts and no columns', () => {
    expect(safetyFactsFrom({})).toBeNull();
    expect(safetyFactsFrom({ household_children_or_elderly: null, no_spray_areas: '   ', chemical_sensitivity_note: 42 })).toBeNull();
    expect(safetyUpdates({}, null, DAY)).toEqual({});
  });

  test('notes are flattened to one line and capped at 200 characters', () => {
    const facts = safetyFactsFrom({ no_spray_areas: `vegetable\n garden  ${'x'.repeat(400)}` });
    expect(facts.noSpray.startsWith('vegetable garden xxx')).toBe(true);
    expect(facts.noSpray.length).toBeLessThanOrEqual(200);
  });

  test('a new row gets all three facts', async () => {
    const writes = setupRow(null);
    const res = await enrichFromCall({
      customerId: 'c1',
      callerPhone: '+19415550100',
      callCreatedAt: DAY,
      extraction: { property: {
        household_children_or_elderly: 'two toddlers live here',
        no_spray_areas: 'vegetable garden by the back fence',
        chemical_sensitivity_note: 'daughter has asthma, reacts to sprays',
      } },
    });
    const row = writes.find((w) => w.op === 'insert').u;
    expect(row.special_instructions).toBe('[call 2026-11-02] Kids/elderly at home: two toddlers live here\n[call 2026-11-02] Do not spray: vegetable garden by the back fence');
    expect(row.chemical_sensitivities).toBe(true);
    expect(row.chemical_sensitivity_details).toBe('[call 2026-11-02] Caller reports: daughter has asthma, reacts to sprays');
    expect(res.applied).toContain('property_preferences_created');
  });

  test('staff text survives: the call lines are appended after it', async () => {
    const writes = setupRow({
      customer_id: 'c1',
      special_instructions: 'Staff: call before arriving',
      chemical_sensitivities: true,
      chemical_sensitivity_details: 'Staff: fragrance sensitivity',
    });
    await enrichFromCall({
      customerId: 'c1',
      callerPhone: '+19415550100',
      callCreatedAt: DAY,
      extraction: { property: { no_spray_areas: 'koi pond', chemical_sensitivity_note: 'husband is asthmatic' } },
    });
    const u = writes.find((w) => w.op === 'update').u;
    expect(u.special_instructions).toBe('Staff: call before arriving\n[call 2026-11-02] Do not spray: koi pond');
    expect(u.chemical_sensitivity_details).toBe('Staff: fragrance sensitivity\n[call 2026-11-02] Caller reports: husband is asthmatic');
    expect(u.chemical_sensitivities).toBe(true);
  });

  test('a reprocess of the same call writes nothing and does not re-raise a cleared flag', async () => {
    const writes = setupRow({
      customer_id: 'c1',
      special_instructions: '[call 2026-11-02] Do not spray: koi pond',
      chemical_sensitivities: false, // staff cleared it after reading the note
      chemical_sensitivity_details: '[call 2026-11-02] Caller reports: husband is asthmatic',
    });
    const res = await enrichFromCall({
      customerId: 'c1',
      callerPhone: '+19415550100',
      callCreatedAt: DAY,
      extraction: { property: { no_spray_areas: 'koi pond', chemical_sensitivity_note: 'husband is asthmatic' } },
    });
    expect(writes).toEqual([]);
    expect(res.applied).toEqual([]);
  });

  test('a call with no safety facts leaves special instructions and the sensitivity alone', async () => {
    const writes = setupRow({ customer_id: 'c1', special_instructions: 'Staff note', chemical_sensitivities: false, chemical_sensitivity_details: null, pet_details: null });
    await enrichFromCall({ customerId: 'c1', callerPhone: '+19415550100', callCreatedAt: DAY, extraction: { property: { pets_on_property: { details: 'one cat' } } } });
    const u = writes.find((w) => w.op === 'update').u;
    expect(u.pet_details).toContain('one cat');
    expect(u).not.toHaveProperty('special_instructions');
    expect(u).not.toHaveProperty('chemical_sensitivities');
  });

  test('a caller whose number is not on file files no safety facts (Codex security #7529)', async () => {
    const writes = setupRow(null, { phone: '+19415550100' });
    await enrichFromCall({
      customerId: 'c1',
      callCreatedAt: DAY,
      callerPhone: '+19415559999',
      extraction: { property: { access_notes: 'gate code is 4545', no_spray_areas: 'herb garden', chemical_sensitivity_note: 'asthma, reacts to sprays', household_children_or_elderly: 'two toddlers' } },
    });
    expect(writes).toEqual([]);
  });

  test('the primary phone calling files the safety facts', async () => {
    const writes = setupRow(null, { phone: '+19415550100' });
    await enrichFromCall({
      customerId: 'c1',
      callCreatedAt: DAY,
      callerPhone: '(941) 555-0100',
      extraction: { property: { no_spray_areas: 'herb garden', chemical_sensitivity_note: 'asthma, reacts to sprays' } },
    });
    const row = writes.find((w) => w.op === 'insert').u;
    expect(row.special_instructions).toContain('Do not spray: herb garden');
    expect(row.chemical_sensitivities).toBe(true);
  });

  test('a pet fact still files when caller-ID verification withholds the safety facts', async () => {
    const writes = setupRow(null, { phone: '+19415550100' });
    await enrichFromCall({
      customerId: 'c1',
      callCreatedAt: DAY,
      callerPhone: '+19415559999',
      extraction: { property: { no_spray_areas: 'herb garden', pets_on_property: { details: 'one cat' } } },
    });
    const row = writes.find((w) => w.op === 'insert').u;
    expect(row.pet_details).toContain('one cat');
    expect(row).not.toHaveProperty('special_instructions');
  });
});
