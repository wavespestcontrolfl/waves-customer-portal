'use strict';

const {
  resolvePetKeepOffSubjects,
  personalizePetAdvisory,
  lawnKeepOffLines,
  loadHomePetProfile,
  GENERIC_KEEP_OFF,
} = require('../services/pet-keep-off');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');
const { countSegments } = require('../services/messaging/segment-counter');

describe('pet-keep-off: personalized people-and-pets keep-off lines (owner 2026-12-20)', () => {
  const threeNamedDogs = {
    pet_count: 3,
    pets_structured: [
      { name: 'Biscuit', type: 'Dog', indoor: 'Both' },
      { name: 'Mochi', type: 'Dog', indoor: 'Both' },
      { name: 'Clover', type: 'Dog', indoor: 'Both' },
    ],
  };

  test('names 1 to 3 eligible pets when all have valid clean names', () => {
    expect(personalizePetAdvisory(
      'Keep people and pets off the lawn until then.',
      { pets_structured: [{ name: 'Barnaby', type: 'Dog', indoor: 'Indoor' }] },
    )).toBe('Keep people and Barnaby off the lawn until then.');

    expect(personalizePetAdvisory(
      'Keep people and pets off the lawn until then.',
      { pets_structured: [{ name: 'Luna', type: 'Dog', indoor: 'Indoor' }, { name: 'Milo', type: 'Dog', indoor: '' }] },
    )).toBe('Keep people, Luna, and Milo off the lawn until then.');

    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', threeNamedDogs))
      .toBe('Keep people, Biscuit, Mochi, and Clover off the lawn until then.');
  });

  test('falls back to count + species ("your 3 dogs", "your dog", "your 2 cats", "your 3 pets") when unnamed, partially unnamed, or 4+ pets', () => {
    const threeUnnamedDogs = {
      pet_count: 3,
      pets_structured: [
        { name: '', type: 'Dog', indoor: 'Both' },
        { name: '', type: 'Dog', indoor: 'Both' },
        { name: '', type: 'Dog', indoor: 'Both' },
      ],
    };
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', threeUnnamedDogs))
      .toBe('Keep people and your 3 dogs off the lawn until then.');

    const fourNamedDogs = {
      pet_count: 4,
      pets_structured: ['A', 'B', 'C', 'D'].map((n) => ({ name: `Pup ${n}`, type: 'Dog', indoor: 'Both' })),
    };
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', fourNamedDogs))
      .toBe('Keep people and your 4 dogs off the lawn until then.');

    const partialInvalid = {
      pet_count: 3,
      pets_structured: [
        { name: 'Pip', type: 'Dog', indoor: 'Indoor' },
        { name: 'Pepper', type: 'Cat', indoor: 'Both' },
        { name: '7', type: 'Cat', indoor: 'Both' },
      ],
    };
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', partialInvalid))
      .toBe('Keep people and your 3 pets off the lawn until then.');

    const threeIndoorCats = {
      pet_count: 3,
      pets_structured: [
        { name: '', type: 'Cat', indoor: 'Indoor' },
        { name: '', type: 'Cat', indoor: 'Indoor' },
        { name: '', type: 'Cat', indoor: 'Indoor' },
      ],
    };
    // Indoor-only cats do not apply to outdoor/lawn keep-off, but DO apply to interior/both pest visits.
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', threeIndoorCats, { scope: 'outside' }))
      .toBe('Keep people and pets off the lawn until then.');
    expect(personalizePetAdvisory('Keep people and pets off treated areas until sprays have dried.', threeIndoorCats, { scope: 'inside' }))
      .toBe('Keep people and your 3 cats off treated areas until sprays have dried.');
    expect(personalizePetAdvisory('Keep people and pets off treated areas until sprays have dried.', threeIndoorCats, { scope: 'both' }))
      .toBe('Keep people and your 3 cats off treated areas until sprays have dried.');
  });

  test('uses pet_count only when pets_structured is empty, and ignores specialty non-roaming entries (fish pond, beehives, birds)', () => {
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', { pet_count: 3, pets_structured: null }))
      .toBe('Keep people and your 3 pets off the lawn until then.');
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', { pet_count: 1, pets_structured: [] }))
      .toBe('Keep people and your pet off the lawn until then.');

    const pondOnly = { pet_count: 1, pets_structured: [{ name: 'Koi', type: 'Fish pond', indoor: 'Outdoor' }] };
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', pondOnly))
      .toBe('Keep people and pets off the lawn until then.');

    const dogPlusPond = {
      pet_count: 2,
      pets_structured: [
        { name: 'Waffles', type: 'Dog', indoor: 'Both' },
        { name: 'Koi', type: 'Fish pond', indoor: 'Outdoor' },
      ],
    };
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', dogPlusPond))
      .toBe('Keep people and Waffles off the lawn until then.');

    // Incomplete structured rows (pet_count > structured rows): never narrow warning to a single named pet.
    const partialStructured = {
      pet_count: 3,
      pets_structured: [{ name: 'Pip', type: 'Dog', indoor: 'Both' }],
    };
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', partialStructured))
      .toBe('Keep people and your 3 pets off the lawn until then.');

    // Dog + outdoor grazing animal or birds: keep generic wording so grazing/bird animals are not silently dropped.
    const dogPlusGrazer = {
      pet_count: 2,
      pets_structured: [
        { name: 'Waffles', type: 'Dog', indoor: 'Both' },
        { name: 'Clover', type: 'Grass eater', indoor: 'Outdoor' },
      ],
    };
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', dogPlusGrazer))
      .toBe('Keep people and pets off the lawn until then.');
  });

  test('upgrades legacy "Keep pets..." advisories cleanly and stays generic when no pets are on file', () => {
    expect(personalizePetAdvisory('Keep pets off treated turf until dry.', threeNamedDogs))
      .toBe('Keep people, Biscuit, Mochi, and Clover off treated turf until dry.');
    expect(personalizePetAdvisory('Keep people and pets off the lawn until then.', null))
      .toBe('Keep people and pets off the lawn until then.');
    expect(resolvePetKeepOffSubjects({ pet_count: 0, pets_structured: [] }).primary).toBe(GENERIC_KEEP_OFF);
  });

  test('compliance guard: pet names that trip customerCopyViolations or non-GSM-7 SMS names fall back safely to count/type', () => {
    const unsafeName = { pet_count: 1, pets_structured: [{ name: 'Safe', type: 'Dog', indoor: 'Both' }] };
    const emailLine = personalizePetAdvisory('Keep people and pets off the lawn until then.', unsafeName);
    expect(emailLine).toBe('Keep people and your dog off the lawn until then.');
    expect(customerCopyViolations(emailLine)).toEqual([]);

    const smsLines = lawnKeepOffLines('watered_in_and_dry', unsafeName);
    expect(smsLines.primary).toBe("Keep people and your dog off the lawn until it's watered in and dry.");
    expect(customerCopyViolations(smsLines.primary)).toEqual([]);

    const emojiDog = { pet_count: 1, pets_structured: [{ name: 'José', type: 'Dog', indoor: 'Both' }] };
    const smsEmoji = lawnKeepOffLines('dry', emojiDog);
    expect(smsEmoji.primary).toBe("Keep people and your dog off the lawn until it's dry.");
    expect(countSegments(smsEmoji.primary).encoding).toBe('GSM_7');

    // Stored advisory with a compliance violation (e.g. gate code or banned phrase) is suppressed even with null/generic petProfile.
    expect(personalizePetAdvisory('Keep people and pets off the lawn — gate code 4821.', null)).toBe('');
    expect(personalizePetAdvisory('Keep people and pets off the lawn — gate code 4821.', threeNamedDogs)).toBe('');
  });

  test('lawnKeepOffLines returns primary, countFallback, and generic variants for SMS segment trimming', () => {
    const out = lawnKeepOffLines('watered_in_and_dry', threeNamedDogs);
    expect(out).toEqual({
      primary: "Keep people, Biscuit, Mochi, and Clover off the lawn until it's watered in and dry.",
      countFallback: "Keep people and your 3 dogs off the lawn until it's watered in and dry.",
      generic: "Keep people and pets off the lawn until it's watered in and dry.",
    });
    expect(lawnKeepOffLines('default', threeNamedDogs)).toBeNull();
  });

  test('loadHomePetProfile personalizes home visits and fails closed on non-home stamped visits or DB errors', async () => {
    const prefsFirst = jest.fn(async () => threeNamedDogs);
    const joinFirst = jest.fn();
    const knex = jest.fn((table) => {
      if (table === 'property_preferences') return { where: jest.fn(() => ({ first: prefsFirst })) };
      return { join: jest.fn(() => ({ where: jest.fn(() => ({ first: joinFirst })) })) };
    });

    // Unstamped visit -> known home -> loads property_preferences directly
    const home = await loadHomePetProfile(knex, {
      customerId: 'cust-1',
      scheduledServiceId: 'svc-1',
      visit: { service_address_line1: null },
    });
    expect(home).toEqual(threeNamedDogs);
    expect(joinFirst).not.toHaveBeenCalled();

    // Divergent stamped visit (rental property) -> fails closed, never queries property_preferences
    prefsFirst.mockClear();
    const rental = await loadHomePetProfile(knex, {
      customerId: 'cust-1',
      scheduledServiceId: 'svc-2',
      visit: {
        service_address_line1: '99 Rental Rd',
        service_address_city: 'Sarasota',
        service_address_zip: '34236',
        address_line1: '1 Home St',
        city: 'Bradenton',
        zip: '34205',
      },
    });
    expect(rental).toBeNull();
    expect(prefsFirst).not.toHaveBeenCalled();

    // Stamped visit matching canonical home -> loads pets
    const matchingStamp = await loadHomePetProfile(knex, {
      customerId: 'cust-1',
      scheduledServiceId: 'svc-3',
      visit: {
        service_address_line1: '1 Home Street',
        service_address_city: 'Bradenton',
        service_address_zip: '34205',
        address_line1: '1 Home St',
        city: 'Bradenton',
        zip: '34205',
      },
    });
    expect(matchingStamp).toEqual(threeNamedDogs);

    // Unknown stamp columns -> queries scheduled_services join customers and enforces visitAtCustomerHome
    prefsFirst.mockClear();
    joinFirst.mockResolvedValueOnce({
      service_address_line1: '99 Other Ave',
      service_address_city: 'Sarasota',
      service_address_zip: '34236',
      address_line1: '1 Home St',
      city: 'Bradenton',
      zip: '34205',
    });
    const remoteJoin = await loadHomePetProfile(knex, {
      customerId: 'cust-1',
      scheduledServiceId: 'svc-4',
      visit: { id: 'svc-4' },
    });
    expect(remoteJoin).toBeNull();
    expect(prefsFirst).not.toHaveBeenCalled();

    // DB error -> fail soft to null
    const brokenKnex = jest.fn(() => { throw new Error('db down'); });
    expect(await loadHomePetProfile(brokenKnex, { customerId: 'cust-1', visit: { service_address_line1: null } })).toBeNull();
  });
});
