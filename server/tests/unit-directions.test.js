/** "End unit upstairs" says where a door is, not which door (owner 2026-12-27). Synthetic addresses only. */
const { isUnitDirections } = require('../utils/address-normalizer');
const { normalizeExtractionV2 } = require('../utils/normalize-extraction-v2');
const { normalizeCallExtraction } = require('../utils/intake-normalize');

test.each(['end unit upstairs', 'End Unit, Upstairs', 'the corner unit', 'upstairs', 'downstairs apartment on the left', 'top floor', 'end unit, 2nd floor'])('%s is directions', (said) => {
  expect(isUnitDirections(said)).toBe(true);
});

test.each(['Unit 7', '7', '#204', 'Apt A', 'B', 'Bldg 2 end unit', 'end unit 12', 'End Unit B', 'Rear', 'Upper', 'Floor 2', 'second floor', 'PH1', '', null, undefined])('%s is not', (said) => {
  expect(isUnitDirections(said)).toBe(false);
});

describe('a call that gave directions in place of a unit', () => {
  const home = { street_line_1: '418 Oak St', street_line_2: 'end unit upstairs', city: 'Bradenton', state: 'FL', postal_code: '34205' };

  test('leaves the unit empty and keeps the words in the access notes', () => {
    const { property } = normalizeExtractionV2({ property: { service_address: home, access_notes: 'Side gate is locked' } });
    expect(property.service_address).toMatchObject({ street_line_1: '418 Oak St', street_line_2: null });
    expect(property.access_notes).toBe('Side gate is locked. end unit upstairs');
  });

  test('keeps the words for another home with that home, and never touches a real unit', () => {
    const { property } = normalizeExtractionV2({ property: { service_address: { ...home, street_line_2: 'Unit 7' }, access_notes: null, additional_properties: [{ ...home, street_line_1: '9 Pine Ct', notes: 'Rental' }, { ...home, street_line_2: 'Apt B', notes: null }] } });
    expect(property.service_address.street_line_2).toBe('Unit 7');
    expect(property.additional_properties.map((p) => [p.street_line_2, p.notes])).toEqual([[null, 'Rental. end unit upstairs'], ['Apt B', null]]);
    expect(property.access_notes).toBeNull();
  });

  test('the first extractor drops them too, so they cannot come back as a second home', () => {
    const flat = { address_line1: '418 Oak St', address_line2: 'End unit upstairs', additional_properties: [{ address_line1: '418 Oak St', address_line2: 'upstairs' }] };
    const said = normalizeCallExtraction(flat);
    expect([said.address_line2, said.additional_properties[0].address_line2]).toEqual([null, null]);
    expect(normalizeCallExtraction({ ...flat, address_line2: 'Unit 7' }).address_line2).toBe('Unit 7');
  });
});
