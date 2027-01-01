const { kindOf, nameKey, mailKey } = require('../services/prospects/association-names');

const { OWNER_WORDS } = require('../services/prospects/association-sync');

describe('kindOf', () => {
  it.each([
    ['SAMPLE OAKS HOMEOWNERS ASSOCIATION INC', 'hoa'],
    ['SAMPLE OAKS HOMEOWNERS ASSOCIATIO', 'hoa'],
    ['SAMPLE MASTER ASSOCATION INC', 'hoa'],
    ['SAMPLE PH 2 HOA INC', 'hoa'],
    ['SAMPLE PARK PROPERTY OWNERS', 'hoa'],
    ['SAMPLE PARK HOMEOWNER INC', 'hoa'],
    ['SAMPLE SHORES ASSO INC', 'hoa'],
    ['SAMPLE LAKES ASSOSIATION INC', 'hoa'],
    ['SAMPLE POA INC', 'hoa'],
    ['SAMPLE PARK ASSC INC', 'hoa'],
    ['SAMPLE BAY CONDOMINIUM ASSN INC', 'condo'],
    ['SAMPLE RANCH COMMUNITY DEVELOPMENT DISTRICT 2', 'district'],
    ['SAMPLE PORT COMMUNITY DEVELOP DISTRICT', 'district'],
  ])('%s is a community the counties are asked for: %s', (name, kind) => {
    expect(kindOf(name)).toBe(kind);
    expect(OWNER_WORDS.some((word) => name.includes(word))).toBe(true);
  });

  it.each([
    'ASSOULINE JANE', 'ASSON, JANE', 'SAMPLE SOUTHEAST PROPERTY OWNER LP', 'SAMPLE SOUTHEAST PROPERTY OWNER',
    'SAMPLE CITY OF (LESSOR) SAMPLE ART ASSN INC (LESSEE)', 'DOE JANE SAMPLE BROS & ASSOC INC',
    'DOE HOA', 'DOE HOA THI', 'HOANG JANE', 'SAMPLE ASSOCIATES LLC', 'SAMPLE ASSOC LLC', 'SAMPLE NATIONAL MORTGAGE ASSOCIATION',
    'SAMPLE SELF STORAGE CONDOMINIUM OWNERS', 'SAMPLE PROFESSIONAL CENTER ASSN INC', 'SAMPLE COMMUNITY CHURCH ASSOCIATION INC',
    'SAMPLE COMMUNITY LLC', '', null,
  ])('%s is not', (name) => expect(kindOf(name)).toBeNull());
});

it('reads two spellings of one association as the same', () => {
  const key = nameKey('THE OAKS AT SAMPLE HOMEOWNERS ASSOCIATION, INC.');
  for (const other of ['OAKS AT SAMPLE HOME OWNERS ASSN INC', 'Oaks at Sample HOA Inc']) expect(nameKey(other)).toBe(key);
  expect(nameKey('OAKS AT SAMPLE SECTION 2 HOMEOWNERS ASSN')).not.toBe(key);
});

describe('mailKey', () => {
  it('reads one office the same with or without its suite', () => {
    const key = mailKey({ street: '100 SAMPLE PARKWAY', zip: '34202' });
    expect(mailKey({ street: '100 Sample Pkwy, Ste A-20', zip: '34202-1234' })).toBe(key);
    expect(mailKey({ street: '100 N SAMPLE PKWY', zip: '34202' })).toBe(key);
    expect(mailKey({ street: '101 SAMPLE PKWY', zip: '34202' })).not.toBe(key);
  });
  it('keeps PO boxes apart, and has no key without a street or a ZIP', () => {
    expect(mailKey({ street: 'P.O. BOX 10', zip: '34276' })).toBe(mailKey({ street: 'PO BOX 10', zip: '34276' }));
    expect(mailKey({ street: 'PO BOX 10', zip: '34276' })).not.toBe(mailKey({ street: 'PO BOX 11', zip: '34276' }));
    expect(mailKey({ street: '', zip: '34276' })).toBeNull();
    expect(mailKey({ street: '100 SAMPLE PKWY', zip: '' })).toBeNull();
  });
});
