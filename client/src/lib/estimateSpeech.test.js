import { describe, expect, it } from 'vitest';
import { readEstimateSpeech, searchServices } from './estimateSpeech';
import { ESTIMATE_SERVICES, offeredServices, openQuestion, serviceAt, serviceByKey } from './estimateServiceCatalog';

const discounts = [{ discount_key: 'senior', name: 'Senior Discount' }, { discount_key: 'military', name: 'Military Discount' }];
const read = (text, extra) => readEstimateSpeech(text, { discounts, ...extra });
const added = (text, extra) => read(text, extra).add.map((row) => row.key);
const clean = { remove: [], issues: [] };

describe('what the estimate box understands', () => {
  it('adds the services and the discount somebody names in one breath', () => {
    expect(read('Pest control and lawn care, add the senior discount.')).toEqual({ commercial: false,
      add: [{ key: 'svcPest', set: {} }, { key: 'svcLawn', set: {} }], discount: 'senior', ...clean,
    });
  });

  it.each([
    ['they have ants and roaches', ['svcPest', 'svcRoach']],
    ['fire ants', ['svcFireAnt']],
    ['bed bugs', ['svcBedbug']],
    ['tree and shrub and the skeeters', ['svcTs', 'svcMosquito']],
    ['termite inspection', ['svcWdo']],
    ['He needs a dead rat out of the attic cleanup', ['svcRodentDeadAnimal', 'svcRodentSanitation']],
    ['remove the wasp nest', ['svcWasp']],
    ['one-time pest control', ['svcOnetimePest']],
    ['lawn care just one time', ['svcOnetimeLawn']],
  ])('"%s"', (text, keys) => {
    const heard = read(text);
    expect(heard.add.map((row) => row.key)).toEqual(keys);
    expect(heard.issues).toEqual([]);
  });

  it.each([
    ['pest control, lawn care and mosquito, nine a year', { svcMosquito: { mosquitoProgram: 'seasonal9' } }],
    ['quarterly pest control and monthly mosquito', { svcPest: { pestFreq: '4' }, svcMosquito: { mosquitoProgram: 'monthly12' } }],
    ['lawn 12 times a year', { svcLawn: { lawnFreq: '12' } }],
    ['inject 5 palms', { svcInjection: { palmTreatmentCount: '5' } }],
  ])('puts the count on the right service: "%s"', (text, sets) => {
    const set = Object.fromEntries(read(text).add.filter((row) => Object.keys(row.set).length).map((row) => [row.key, row.set]));
    expect(set).toEqual(sets);
  });

  it('asks when the count is not one we sell', () => {
    expect(read('pest control 9 times a year').issues).toEqual([{ type: 'count', key: 'svcPest', count: 9 }]);
  });

  it.each([
    ['termite bait stations monthly', 'svcTermiteBait', 12],
    ['palm injection quarterly', 'svcInjection', 4],
    ['pest control 9', 'svcPest', 9],
    ['rodent bait stations one time', 'svcRodentBait', 'once'],
  ])('asks about a count this service cannot take: "%s"', (text, key, count) => {
    expect(read(text).issues).toEqual([{ type: 'count', key, count }]);
  });

  it('asks about a count with no service, and leaves other numbers alone', () => {
    expect(read('nine a year').issues).toEqual([{ type: 'unknown', heard: '9 a year' }]);
    expect(read('pest control for one house').issues).toEqual([]);
    expect(read('pest control, 20 percent discount').issues).toEqual([{ type: 'discount', heard: 'percent discount' }]);
  });

  it('takes services and discounts off', () => {
    expect(read('take off mosquito and lawn, add rodent bait', { onEstimate: ['svcMosquito', 'svcLawn'] }))
      .toMatchObject({ add: [{ key: 'svcRodentBait' }], remove: ['svcMosquito', 'svcLawn'] });
    expect(read('no senior discount').discount).toBeNull();
    expect(read('remove the wasp nest', { onEstimate: ['svcWasp'] })).toMatchObject({ add: [], remove: ['svcWasp'] });
    expect(added('pest control but no lawn care')).toEqual(['svcPest']);
  });

  it.each([
    ['do not add mosquito', [], []],
    ['they don’t want mosquito', [], []],
    ['they do not really need lawn care, add pest control', [], ['svcPest']],
    ['no mosquito, lawn care', [], ['svcLawn']],
    ['do not include lawn care', ['svcLawn'], [], ['svcLawn']],
    ['no need for lawn care', ['svcLawn'], [], ['svcLawn']],
    ['do not remove pest control', ['svcPest'], []],
    ['don’t skip pest control', ['svcPest'], []],
  ])('keeps the "not" with its verb: "%s"', (text, onEstimate, add, remove = null) => {
    const heard = read(text, { onEstimate });
    expect(heard.add.map((row) => row.key)).toEqual(add);
    if (remove) expect(heard.remove).toEqual(remove);
    else expect(heard.remove.filter((key) => onEstimate.includes(key))).toEqual([]);
  });

  it('reads 1,500 as one number, and asks about 7.5', () => {
    expect(read('lawn plugging 1,500').add).toEqual([{ key: 'svcPlugging', set: { plugArea: '1500' } }]);
    expect(read('slab pre-treat 2,000, pest control')).toMatchObject({ add: [{ key: 'svcPreslab', set: { preslabSqft: '2000' } }, { key: 'svcPest', set: {} }], issues: [] });
    expect(read('termite foam 7.5')).toMatchObject({ add: [{ key: 'svcFoam', set: {} }], issues: [{ type: 'unknown', heard: '7.5' }] });
  });

  it('never drops what it did not understand', () => {
    expect(read('pest control and gutter cleaning').issues).toEqual([{ type: 'unknown', heard: 'gutter cleaning' }]);
    expect(read('pest control and mosqito').issues).toEqual([{ type: 'maybe', key: 'svcMosquito', heard: 'mosqito' }]);
    expect(read('give them a 20 percent discount').issues).toEqual([{ type: 'discount', heard: 'percent discount' }]);
    expect(read('senior discount', { discounts: [] }).issues).toEqual([{ type: 'discount', heard: 'senior discount' }]);
    expect(read('ticks', { offered: ['svcPest'] }).issues).toEqual([{ type: 'unknown', heard: 'ticks' }]);
  });

  it('understands every service by its own name', () => {
    for (const service of ESTIMATE_SERVICES) expect(read(service.label), service.label).toMatchObject({ add: [{ key: service.key }], issues: [] });
  });
});

describe('the list under the box', () => {
  const names = (text, flags) => searchServices(text, offeredServices(flags)).map((service) => service.label);
  it('shows every service we offer while the box is empty, and hides the ones that are switched off or no longer sold', () => {
    const shown = names('', { misting: true, deadAnimal: true, bedWeeds: true });
    expect(shown).toHaveLength(ESTIMATE_SERVICES.length - 3);
    expect(shown).toContain('Termite trenching');
    expect(shown).not.toContain('Trap-only monitoring');
    expect(names('trap only')).toEqual(['Rodent trapping']);
    expect(shown).not.toContain('Tick control');
    expect(shown).not.toContain('Fire ant yard treatment');
    expect(names('')).not.toContain('Mosquito misting system');
    expect(names('')).not.toContain('Bed weed control');
  });
  it('finds a service by its name or by an everyday word', () => {
    expect(names('law')).toContain('Recurring lawn care');
    expect(names('rat')).toEqual(['Rodent bait stations', 'Rodent trapping']);
    expect(names('ant')).toEqual(['Recurring pest control']);
    expect(names('zzz')).toEqual([]);
  });
});

describe('a commercial property', () => {
  const read = (text, options) => readEstimateSpeech(text, options);
  it('is heard as one, and "monthly" then sets the commercial plan', () => {
    expect(read('commercial property, monthly pest control')).toMatchObject({ commercial: true, add: [{ key: 'svcPest', set: { commercialPestCadence: 'monthly' } }], issues: [] });
    expect(read('monthly pest control')).toMatchObject({ commercial: false, add: [{ key: 'svcPest', set: { pestFreq: '12' } }] });
    expect(read('not commercial, pest control', { onEstimate: ['svcPest'] })).toMatchObject({ commercial: false, add: [{ key: 'svcPest' }], remove: [], issues: [] });
    expect(read('not commercial, monthly pest control', { commercial: true })).toMatchObject({ commercial: false, add: [{ key: 'svcPest', set: { pestFreq: '12' } }] });
    expect(read('it is a residential property', { commercial: true })).toMatchObject({ commercial: false, issues: [] });
    expect(read('no commercial pest control', { commercial: true, onEstimate: ['svcPest'] })).toMatchObject({ commercial: true, remove: ['svcPest'] });
    expect(read('not commercial and pest control')).toMatchObject({ commercial: false, add: [{ key: 'svcPest' }], remove: [] });
    expect(read('no commercial pest control', { onEstimate: ['svcPest'] })).toMatchObject({ commercial: false, add: [], remove: ['svcPest'] });
  });
});

describe('what must be answered before a price', () => {
  it('asks mosquito 9 or 12 once, and the palm count only when the property has none', () => {
    const mosquito = serviceByKey('svcMosquito');
    expect(openQuestion(mosquito, { mosquitoProgram: 'monthly12' }, new Set()).field).toBe('mosquitoProgram');
    expect(openQuestion(mosquito, { mosquitoProgram: 'monthly12' }, new Set(['svcMosquito.mosquitoProgram']))).toBeNull();
    const palms = serviceByKey('svcInjection');
    expect(openQuestion(palms, { palmCount: '4' }, new Set())).toBeNull();
    expect(openQuestion(palms, { palmCount: '' }, new Set()).field).toBe('palmTreatmentCount');
  });
  it('asks a business which roach, and a home nothing: any roach is the one treatment', () => {
    expect(openQuestion(serviceByKey('svcRoach'), { roachType: 'REGULAR' }, new Set())).toBeFalsy();
    const roach = serviceAt(serviceByKey('svcRoach'), true);
    expect(openQuestion(roach, { roachType: 'GERMAN' }, new Set()).field).toBe('roachType');
    expect(openQuestion(roach, { roachType: 'GERMAN' }, new Set(['svcRoach.roachType']))).toBeNull();
  });
});
