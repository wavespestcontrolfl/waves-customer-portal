/** The one address-box rule (services/address-ask-notice.js). Synthetic addresses only. */
const { addressAskNotice } = require('../services/address-ask-notice');

const HOME = { line1: '418 Oak St', line2: null, city: 'Bradenton', zip: '34205' };
const CALL_AT = '2026-12-23T18:00:00Z';
const call = (over = {}) => ({ id: 'call-1', created_at: CALL_AT, ai_address_validation: { status: 'missing_component' }, ...over });
const card = (reason_code, payload = {}, over = {}) => ({
  id: `${reason_code}-1`, call_log_id: 'call-1', created_at: CALL_AT, reason_code, payload, ...over,
});
const heard = (street_line_1, over = {}) => ({ heard_address: { street_line_1, street_line_2: null, city: null, postal_code: null, ...over } });
const judge = (cards, over = {}) => addressAskNotice({ cards: [].concat(cards), calls: [call()], selected: HOME, homes: [HOME], ...over });

describe('no street heard', () => {
  test('the trigger case: a later call agreed only a time, and the saved address is complete -> nothing', () => {
    expect(judge(card('missing_service_address', { ...heard(null), on_file_address: { address_line1: '418 Oak St' } }))).toBeNull();
  });

  test('says what is missing from an incomplete address', () => {
    expect(judge(card('missing_service_address', heard(null)), { selected: { line1: '418 Oak St', city: 'Bradenton' } }))
      .toMatchObject({ kind: 'incomplete', message: 'Missing: ZIP.\nOn file: 418 Oak St, Bradenton.' });
    expect(judge(card('missing_service_address', heard(null)), { selected: {} }).message).toBe('Missing: street, city, ZIP.');
    expect(judge(card('missing_service_address', heard(null)), { selected: { ...HOME, line1: 'Oak St' } }).message).toContain('Missing: house number.\n');
    expect(judge(card('missing_service_address', heard(null)), { selected: { ...HOME, line1: '418' } }).message).toContain('Missing: street name.\n');
  });

  test.each([
    ['a second-address card on the call', { siblings: [{ call_log_id: 'call-1', reason_code: 'second_service_address' }] }, {}],
    ['another property in the call', { calls: [call({ ai_extraction_enriched: { property: { additional_properties: [{}] } } })] }, {}],
    ['another property when the card was filed', {}, { locality_context: { additional_properties_count: 1 } }],
    ['a move', { calls: [call({ call_summary: 'Caller just moved into a house and wants service.' })] }, {}],
    ['a different town', {}, { heard_address: { street_line_1: null, city: 'Venice' } }],
    ['a different ZIP', {}, { heard_address: { street_line_1: null, postal_code: '34293' } }],
  ])('%s -> asks to check the home', (_label, over, payload) => {
    expect(judge(card('missing_service_address', { ...heard(null), ...payload }), over)).toMatchObject({ kind: 'other_home' });
  });

  test.each(['The visit was moved to Tuesday.', 'He is moving the visit to Friday.'])('moving a visit is not moving home: %s', (call_summary) => {
    expect(judge(card('missing_service_address', heard(null)), { calls: [call({ call_summary })] })).toBeNull();
  });

  test('two town names for one ZIP are the same place', () => {
    expect(judge(card('address_unverified', heard(null, { city: 'Lakewood Ranch' })), { selected: { ...HOME, zip: '34211' } })).toBeNull();
  });

  test('several homes: asks which one until staff pick', () => {
    const homes = [HOME, { ...HOME, line1: '9 Pine Ct' }];
    expect(judge(card('missing_service_address', heard(null)), { homes })).toMatchObject({ kind: 'which_home' });
    expect(judge(card('missing_service_address', heard(null)), { homes, picked: true })).toBeNull();
  });
});

describe('a different address was heard', () => {
  test.each([
    ['412 Oak St'], ['4180 Oak St'], ['418 Oak Grove St'], ['418 Oak St East'], ['418 Elm St'], ['418 Oak Ave'], ['Oak Ave'], ['418 1/2 Oak St'], ['4l8 Oak St'], ['???'],
  ])('proof never hides %s', (street) => {
    const result = judge(card('address_unverified', heard(street)), { belongs: true, picked: true });
    expect(result).toMatchObject({ kind: 'differs', heading: 'Two different addresses', cardId: 'address_unverified-1', callId: 'call-1' });
    expect(result.message).toContain('On file: 418 Oak St, Bradenton, 34205.');
    expect(result.message).toContain(`Heard on the Dec 23 call: ${street}`);
  });

  test('a different unit, or the same street in another ZIP, is a different door', () => {
    expect(judge(card('address_unverified', heard('418 Oak St', { street_line_2: 'Apt 5' })), { selected: { ...HOME, line2: 'Apt 4' }, belongs: true }))
      .toMatchObject({ kind: 'differs' });
    expect(judge(card('address_unverified', heard('418 Oak St, Apt 4')), { selected: { ...HOME, line2: 'Apt 5' }, belongs: true })).toMatchObject({ kind: 'differs' });
    expect(judge(card('address_unverified', heard('418 Oak St', { postal_code: '34293' })), { belongs: true })).toMatchObject({ kind: 'differs' });
  });

  test('a longer street name is not the short one said in full', () => {
    const selected = { ...HOME, line1: '418 Oak Grove St' };
    expect(judge(card('address_unverified', heard('418 Oak St')), { selected, belongs: true })).toMatchObject({ kind: 'differs' });
    expect(judge(card('address_unverified', heard('418 Oak Grove')), { selected, belongs: true })).toBeNull();
  });

  test('names the customer\'s other home when that is what was heard', () => {
    const homes = [HOME, { ...HOME, label: 'Rental', line1: '412 Oak Street' }];
    expect(judge(card('address_unverified', heard('412 Oak St')), { homes, picked: true }).message)
      .toContain('That matches another home on this account: Rental, 412 Oak Street, Bradenton, 34205.');
  });

  test('uses the number the caller spoke, the garbled street, and the call record when the card has none', () => {
    expect(judge(card('on_file_house_number_conflict', { stated_street: '418 Oak St', spoken_street: '481 Oak St' }), { belongs: true }).message).toContain('481 Oak St');
    expect(judge(card('address_recovered', { address_as_heard: '418 Yolk St', address_candidates: ['418 Oak St, Bradenton'] }), { belongs: true }).message)
      .toContain('Possible matches: 418 Oak St, Bradenton.');
    const v1 = [call({ ai_extraction: JSON.stringify({ address_line1: '12 Elm Rd' }) })];
    expect(judge(card('missing_service_address', heard(null)), { calls: v1, belongs: true })).toMatchObject({ kind: 'differs' });
  });

  test('outranks every other ask on the customer\'s other calls', () => {
    const cards = [
      card('missing_unit_number', { unit_ask_building: { street_line_1: '418 Oak St' } }, { call_log_id: 'call-2' }),
      card('address_unverified', heard('412 Oak St')),
    ];
    expect(judge(cards)).toMatchObject({ kind: 'differs', callId: 'call-1' });
  });

  test('a cleared house-number card is no longer an address ask', () => {
    expect(judge(card('on_file_house_number_conflict', { stated_street: '412 Oak St', address_dispute_cleared_at: CALL_AT }))).toBeNull();
  });
});

describe('spelling is not a difference', () => {
  test.each([
    ['1 Samplebrook Rd', '1 Sample Brook Road'], ['1 Sample Gln', '1 Sample Glen'], ['1 Twelfth St West', '1 12th Street W'],
    ['1 Sample', '1 Sample Ave'], ['1', '1 Sample Ct East'], ['5 Oak St Apt 4', '5 Oak Street #4'],
  ])('%s = %s', (said, line1) => {
    expect(judge(card('address_unverified', heard(said)), { selected: { ...HOME, line1 }, belongs: true })).toBeNull();
  });
});

describe('unit owed', () => {
  const owed = [card('address_unverified', heard('418 Oak St')), card('missing_unit_number', { unit_ask_building: { street_line_1: '418 Oak Street', city: 'Bradenton', postal_code: '34205' } })];
  test('asks while the selected address has no unit, even with proof', () => {
    expect(judge(owed, { belongs: true })).toMatchObject({ kind: 'unit', message: 'The caller gave the building but no unit number: 418 Oak Street, Bradenton, 34205.' });
  });
  test.each([{ line2: 'Unit 7' }, { line1: '418 Oak St Unit 7' }, { line1: '418 Oak St, Unit 7' }])('is answered by a unit on the address: %j', (unit) => {
    expect(judge(owed, { selected: { ...HOME, ...unit } })).toBeNull();
  });
  test('a home someone said has no unit is not asked for one, until a caller gives one', () => {
    const picks = [{ address: HOME, heard: [], noUnit: true }];
    expect(judge(owed, { picks })).toBeNull();
    expect(judge(owed, { picks: [{ ...picks[0], noUnit: false }] })).toMatchObject({ kind: 'unit', actions: expect.arrayContaining(['no_unit']) });
    expect(judge(card('address_unverified', heard('418 Oak St', { street_line_2: 'Unit A' })), { picks })).toMatchObject({ kind: 'unit' });
  });
  test('shows a unit the caller gave that the address lacks', () => {
    expect(judge(card('address_unverified', heard('418 Oak St', { street_line_2: 'Unit A' })), { belongs: true }))
      .toMatchObject({ kind: 'unit', message: 'Heard on the Dec 23 call: 418 Oak St Unit A. On file: 418 Oak St, Bradenton, 34205, with no unit.' });
  });
});

describe('same street, not accepted by Google', () => {
  const same = card('address_unverified', heard('418 Oak St'));
  test.each([
    ['missing_component', 'Google could not find this address'], ['confirm_needed', 'Google could not confirm this address'],
    ['api_unavailable', 'This address has not been checked yet'], ['out_of_service_area', 'Google places this address outside our service area'],
  ])('%s -> "%s", until something ties the customer to it', (status, heading) => {
    const calls = [call({ ai_address_validation: { status } })];
    expect(judge(same, { calls })).toMatchObject({ kind: 'unconfirmed', heading });
    expect(judge(same, { calls, belongs: true })).toBeNull();
  });
  test('Google accepting a street heard badly is not proof; accepting one heard well asks nothing', () => {
    const calls = [call({ ai_address_validation: { status: 'validated_accept' }, ai_extraction: { address_line1: '418 Oak St' } })];
    expect(judge(card('address_readback'), { calls })).toMatchObject({ kind: 'unconfirmed', heading: 'This address was hard to hear on the call' });
    expect(judge(same, { calls })).toBeNull();
  });
});

test('a check made for a different customer shows ahead of its unit ask, until something ties this customer to it', () => {
  const cards = [card('missing_unit_number'), card('on_file_proof_customer_mismatch')];
  expect(judge(cards)).toMatchObject({ kind: 'other_customer' });
  expect(judge(cards[1], { belongs: true })).toBeNull();
});

test('no open card, no box', () => {
  expect(judge([], { selected: {} })).toBeNull();
});

describe('Confirm is offered only when a yes settles it', () => {
  const at = '2026-12-23T18:05:00.000Z';
  const doubt = (over) => card('address_unverified', heard('418 Oak St'), { updated_at: at, ...over });
  const offered = (cards, over) => judge(cards, { saved: true, ...over })?.confirm;

  test('an unproven address, and a call that may mean another home', () => {
    expect(offered(doubt())).toEqual({ address: '418 Oak St, Bradenton, 34205', cards: [{ id: 'address_unverified-1', updated_at: at }] });
    const moved = { calls: [call({ call_summary: 'Caller just moved into a house.' })] };
    expect(offered(card('missing_service_address', heard(null)), moved)).toMatchObject({ cards: [{ id: 'missing_service_address-1' }] });
  });

  test('one yes covers every call that heard this address, and no call that did not', () => {
    const calls = [call(), call({ id: 'call-2' }), call({ id: 'call-3', call_summary: 'Caller just moved into a house.' })];
    const second = doubt({ id: 'second', call_log_id: 'call-2' });
    const other = card('missing_service_address', heard(null), { id: 'other', call_log_id: 'call-3' });
    const judged = judge([second, doubt(), other], { saved: true, calls });
    // The other home asks first; its yes closes only its own card.
    expect(judged).toMatchObject({ kind: 'other_home', confirm: { cards: [{ id: 'other' }] } });
    expect(offered([second, doubt()], { calls }).cards.map((c) => c.id)).toEqual(['address_unverified-1', 'second']);
  });

  test('a retired recovery closes with its call, so it cannot bring the box back', () => {
    const retired = card('address_recovered', { ...heard('418 Oak St'), recovery_superseded_at: at });
    expect(offered([doubt(), retired]).cards).toHaveLength(2);
  });

  test.each([
    ['a different house number', doubt({ payload: heard('412 Oak St') }), {}],
    ['a missing unit', card('missing_unit_number', heard('418 Oak St')), {}],
    ['an incomplete address', doubt(), { selected: { ...HOME, zip: '' } }],
    ['an address that is not saved on the customer', doubt(), { saved: false }],
    ['several homes and none picked', doubt(), { homes: [HOME, { ...HOME, line1: '9 Pine Ct' }] }],
    ['a house-number card on the same call', [doubt(), card('on_file_house_number_conflict', { address_dispute_cleared_at: at })], {}],
  ])('not for %s', (_label, cards, over) => {
    expect(judge(cards, { saved: true, ...over })).toBeTruthy();
    expect(offered(cards, over)).toBeNull();
  });
});
