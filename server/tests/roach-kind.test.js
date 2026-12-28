const { NATIVE_CARD_KEY, roachCardKey, roachPick, roachTipKey } = require('../services/roach-kind');
const { followupVisitMatch, matchServiceProtocol } = require('../services/protocol-matcher');
const { resolveServiceProtocol } = require('../services/protocol-service-library');
const protocols = require('../config/protocols.json');

const cardOf = (name, serviceKey, isFollowup = false) => followupVisitMatch(matchServiceProtocol(protocols, name, { serviceKey }), isFollowup).matchedVisit.visit;
const noRead = () => { throw new Error('read'); };

describe('which roach a cockroach visit treats', () => {
  test('the pick decides the card, whatever the booking is called', async () => {
    const key = (kind, own = 'cockroach_control') => roachCardKey(noRead, { roach_kind: kind }, own);
    expect(cardOf('Cockroach Treatment Service', await key('native'))).toBe(2);
    expect(cardOf('Cockroach Treatment Service', await key('german'))).toBe(1);
    expect(cardOf('Initial Native Roach Knockdown Service', await key('german', 'pest_initial_palmetto_knockdown'))).toBe(1);
  });

  test('nobody picked, or another service: the booking decides', async () => {
    expect(await roachCardKey(noRead, {}, 'cockroach_control')).toBeNull();
    expect(await roachCardKey(noRead, { roach_kind: 'native' }, 'vehicle_german_roach')).toBeNull();
    expect(await roachCardKey(noRead, { roach_kind: 'native' }, 'pest_general_quarterly')).toBeNull();
  });

  test('the report tips are for the roach on the screen: an unpicked Cockroach Treatment opens on German', async () => {
    const key = (visit, own = 'cockroach_control', read = noRead) => roachTipKey(read, visit, own);
    expect(await key({})).toBe('german_roach');
    expect(await key({ roach_kind: 'german' })).toBe('german_roach');
    expect(await key({ roach_kind: 'native' })).toBe('cockroach_control');
    expect(await key({ roach_kind: 'native' }, 'german_roach')).toBe('cockroach_control');
    expect(await key({ roach_kind: 'german' }, 'pest_initial_palmetto_knockdown')).toBe('german_roach');
    const first = () => ({ whereIn: () => ({ whereNotNull: () => ({ first: async () => ({ roach_kind: 'native' }) }) }) });
    expect(await key({ followup_source_service_id: 'v1' }, 'cockroach_control', first)).toBe('cockroach_control');
    // Every other booking keeps its own tips.
    for (const own of ['pest_initial_palmetto_knockdown', 'german_roach_initial', 'vehicle_german_roach', 'pest_general_quarterly', null]) expect(await key({}, own)).toBe(own);
  });

  test('a native second treatment does not get the German follow-up card', () => {
    expect(cardOf('Cockroach Treatment Service', NATIVE_CARD_KEY, true)).toBe(2);
    expect(cardOf('German Roach Treatment 2', NATIVE_CARD_KEY)).toBe(2);
    expect(cardOf('German Roach Treatment 2', 'german_roach')).toBe(3);
    expect(cardOf('Cockroach Treatment Service', 'german_roach', true)).toBe(3);
  });

  test.each([
    ['cockroach_control', 'Cockroach Control Service'], ['german_roach', 'German Roach Treatment'],
    ['german_roach_initial', 'German Roach Initial Treatment'], ['pest_initial_palmetto_knockdown', 'Initial Native Roach Knockdown Service'],
  ])('%s has an SOP for every card a pick can open, the German follow-up too', (service_key, name) => {
    const steps = ['1', '2', '3'].map((visit) => resolveServiceProtocol({ id: 'x', service_key, name, category: 'pest_control' }, protocols, { visit }));
    expect(steps.map(({ available, visitNumber }) => [available, visitNumber])).toEqual([[true, 1], [true, 2], [true, 3]]);
  });

  test('the close-out reads a picked native visit as the native card (roach-sheet-rows.js goes by this reason)', () => {
    expect(matchServiceProtocol(protocols, 'Cockroach Treatment Service', { serviceKey: NATIVE_CARD_KEY }).reason).toBe('american_roach_exterior');
  });

  test.each(['Asian Cockroach Treatment', 'Asian Roach Control', 'Surinam Cockroach Treatment', 'Surinam Roach Control'])('%s opens the native card', (name) => {
    expect(cardOf(name, null)).toBe(2);
  });

  test('the screen shows the roach whose card it has, and no choice on any other visit', () => {
    const facts = { roachPickable: true };
    expect(roachPick(facts, { programKey: 'cockroach', visitNumber: 2 })).toEqual({ roach: { kind: 'native' } });
    expect(roachPick(facts, { programKey: 'cockroach', visitNumber: 3 })).toEqual({ roach: { kind: 'german' } });
    expect(roachPick({}, { programKey: 'cockroach', visitNumber: 1 })).toEqual({});
    expect(roachPick(facts, null)).toEqual({});
  });
});
