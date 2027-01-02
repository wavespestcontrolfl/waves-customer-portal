const protocols = require('../config/protocols.json');
const { cardKeyFor } = require('../services/reservice-pest-card');
const { matchServiceProtocol, followupVisitMatch } = require('../services/protocol-matcher');
const { gearFor } = require('../services/visit-gear');
const { plannedVisitUse } = require('../services/job-card');

const KEY = 'pest_re_service';
const reservice = (extra) => ({ service_type: 'Pest Control Re-Service', ...extra });
const cardOf = (visit, serviceKey = KEY) => {
  const match = matchServiceProtocol(protocols, visit.service_type, { serviceKey: cardKeyFor(visit, serviceKey) });
  return { card: match.reason, products: match.matchedVisit.mixRates.map((row) => row.product) };
};

describe('a pest re-service gets the card of the pest it was booked for', () => {
  test('German roaches named in the visit note', () => {
    const { card, products } = cardOf(reservice({ notes: 'Pest Control Re-Service (no charge under quarterly plan): German cockroach activity in the kitchen.' }));
    expect(card).toBe('reservice_german_roach');
    expect(products).toContain('Atticus Antapex WSG');
    expect(products).not.toContain('LESCO Crosscheck Plus');
  });

  test('spiders get Onslaught FastCap, Cyzmic CS or Crosscheck', () => {
    expect(cardOf(reservice({ customer_request: 'Worried about spiders on the lanai' }))).toEqual({ card: 'reservice_spiders', products: ['Onslaught FastCap', 'Cyzmic CS', 'LESCO Crosscheck Plus', 'LESCO 90/10 Nonionic Surfactant'] });
  });

  test('ants get Antapex inside and Navigator SC outside, from a picker chip too', () => {
    const { card, products } = cardOf(reservice({ customer_request_pests: ['ants'] }));
    expect(card).toBe('reservice_ants');
    expect(products).toEqual(['Atticus Antapex WSG', 'Atticus Antapex WSG', 'Navigator SC', 'LESCO Crosscheck Plus', 'LESCO Crosscheck Plus']);
    expect(cardOf(reservice({ customer_request_pests: '["ants"]' })).card).toBe('reservice_ants');
  });

  test.each([
    ['nothing named', {}],
    ['two pests named', { customer_request: 'Ants in the kitchen and spiders outside' }],
    ['roaches with no species', { customer_request_pests: ['roaches'] }],
    ['a pest ruled out', { customer_request: 'She has not seen any German roaches' }],
    ['Pharaoh ants under a plain ants pick', { customer_request_pests: ['ants'], customer_request: "Pharaoh ants in the bathroom" }],
    ["Pharaoh's ants, spelled another way", { customer_request_pests: ['ants'], notes: "Pharoah's ants" }],
    ['fire ants and spiders', { customer_request: 'Fire ants in the yard and spiders on the lanai' }],
    ['fire ants ruled out, no other pest', { customer_request: 'It is not fire ants' }],
    ['ants and roaches picked', { customer_request_pests: ['ants', 'roaches'] }],
    ['ants and something else picked', { customer_request_pests: ['ants', 'other'] }],
    ['spiders and wasps', { customer_request: 'Spiders and wasps on the lanai' }],
    ['German and American roaches', { notes: 'German roaches inside, palmetto bugs in the garage' }],
    ['a word that only contains a pest', { notes: 'Tenant wants plants left alone' }],
  ])('%s keeps the general card', (_name, extra) => {
    expect(cardOf(reservice(extra)).card).toBe('general_pest');
  });

  test.each([
    ['roaches picked, German named', { customer_request_pests: ['roaches'], customer_request: 'German roaches in the kitchen' }, 'reservice_german_roach'],
    ['something else picked, spiders named', { customer_request_pests: ['other'], customer_request: 'Spiders in the garage' }, 'reservice_spiders'],
    ['another pest ruled out', { customer_request: 'Ants in the kitchen, no roaches' }, 'reservice_ants'],
    ['fire ants', { customer_request: 'Fire ants by the mailbox' }, 'reservice_ants'],
    ['fire ants under a plain ants pick', { customer_request_pests: ['ants'], customer_request: 'Fire ants by the mailbox' }, 'reservice_ants'],
    ['fire ants and house ants', { customer_request: 'Fire ants outside and tiny ants in the kitchen' }, 'reservice_ants'],
    ['an ant ruled out beside another', { customer_request: 'Not fire ants. Tiny ants on the counter' }, 'reservice_ants'],
  ])('%s keeps the pest card', (_name, extra, card) => {
    expect(cardOf(reservice(extra)).card).toBe(card);
  });

  test('a ruled-out pest does not hide the one that was reported', () => {
    expect(cardOf(reservice({ notes: 'No ants. German roaches under the sink' })).card).toBe('reservice_german_roach');
  });

  test('only a re-service: a regular quarterly visit keeps its card, a free callback under that key does not', () => {
    const visit = { service_type: 'Quarterly Pest Control Service', notes: 'Customer mentioned spiders' };
    expect(cardKeyFor(visit, 'pest_general_quarterly')).toBe('pest_general_quarterly');
    expect(cardOf({ ...visit, is_callback: true }, 'pest_general_quarterly').card).toBe('reservice_spiders');
    expect(cardKeyFor({ service_type: 'Lawn Re-Service', is_callback: true, notes: 'ants' }, 'lawn_re_service')).toBe('lawn_re_service');
  });
});

test('booked from a finished visit, it still gets the treatment card and not the follow-up card, which lists no product', () => {
  const match = matchServiceProtocol(protocols, 'Pest Control Re-Service', { serviceKey: cardKeyFor(reservice({ notes: 'German roaches' }), KEY) });
  expect(followupVisitMatch(match, true).matchedVisit.visit).toBe(1);
});

describe('what the truck and the buy list plan for it', () => {
  test('a German roach re-service brings the indoor roach gear', () => {
    const services = [{ name: 'Pest Control Re-Service', serviceKey: cardKeyFor(reservice({ notes: 'German roaches' }), KEY) }];
    expect(gearFor({ services, required: [[]], products: [] }).map((item) => item.key)).toEqual(expect.arrayContaining(['bg_sprayer', 'vacuum', 'flashlight']));
  });

  test('a spider re-service plans Onslaught, not the house mix', () => {
    const row = (id, name, epa) => ({ id, name, epa_reg_number: epa, active: true, inventory_unit: 'fl_oz', inventory_on_hand: 16, aliases: [] });
    const catalog = [row('onslaught', 'Onslaught Fastcap', '1021-2574'), row('crosscheck', 'LESCO Crosscheck Plus', '10404-120'), row('navigator', 'Navigator SC', '93182-23')];
    const facts = { serviceType: 'Pest Control Re-Service', serviceKey: KEY, serviceCategory: 'pest_control', scheduledDate: '2026-12-24', addons: [] };
    const idsOf = (cardKey) => plannedVisitUse({ ...facts, cardKey }, { catalog, protocols }).items.map((item) => item.productId);
    expect(idsOf(cardKeyFor(reservice({ notes: 'spiders' }), KEY))).toEqual(['onslaught']);
    expect(idsOf(KEY)).toContain('crosscheck');
    // 1.5 fl oz is a full tank at Low (1.34), so it is enough: the need is the tank's own amount, not four times the 1 gal one.
    Object.assign(catalog[0], { inventory_on_hand: 1.5, inventory_unit: 'fl_oz' });
    catalog[1].inventory_on_hand = 64;
    expect(plannedVisitUse({ ...facts, cardKey: cardKeyFor(reservice({ notes: 'spiders' }), KEY) }, { catalog, protocols }).items).toEqual([{ productId: 'onslaught', need: 1.34, unit: 'fl_oz' }]);
    // Any one of the three is enough: with no Onslaught on the truck, the next one on hand is planned.
    catalog[0].inventory_on_hand = 0;
    expect(idsOf(cardKeyFor(reservice({ notes: 'spiders' }), KEY))).toEqual(['crosscheck']);
    catalog.push(row('cyzmic', 'Cyzmic CS', '53883-389'));
    expect(idsOf(cardKeyFor(reservice({ notes: 'spiders' }), KEY))).toEqual(['cyzmic']);
  });
});
