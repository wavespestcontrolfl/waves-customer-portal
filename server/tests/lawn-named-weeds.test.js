const { namedWeedKeys, parseWeedKeys, weedLabels } = require('../../shared/lawn-named-weeds.cjs');

describe('namedWeedKeys: the weeds a technician names in the visit note', () => {
  test.each([
    ['Dollarweed by the driveway, some crab grass out back', ['dollarweed', 'crabgrass']],
    ['Nutsedge near the pump. Lawn looks good', ['sedge']],
    ['Dollar weed by the driveway, no bugs', ['dollarweed']],
    ['Clover and spurge in back, no sign of chinch bugs. No issues', ['spurge', 'clover']],
    ['Broadleaf weeds along the fence', ['weeds']],
    ['weeds are bad: mostly doveweed', ['doveweed']],
    ['No weeds today, but clover by the mailbox', ['clover']],
  ])('%s', (note, keys) => expect(namedWeedKeys(note)).toEqual(keys));

  test.each([
    ['', null, undefined],
    ['No weeds', "Didn't see any crabgrass", 'Free of dollarweed'],
    ['Applied weed control', 'Next visit: pre-emergent weed barrier', 'Used the weed-free mix'],
    ['Dollarweed is dead', 'Sedge gone', 'The seaweed smell is from the canal'],
    ['Crabgrass preventer applied', 'Dollarweed treated last visit', 'Dollarweed cleared'],
    ['Customer asked about dollarweed, none found', 'Dollar weed, not seen today', 'Torpedograss by the pond'],
    ['No dollarweed, crabgrass or sedge', 'Last visit: clover', 'No weeds: dollarweed, sedge'],
    ['Weeds: no', 'Dollarweed, crabgrass: none found', 'Dollarweed? None.'],
    ['No weeds. Used weed & feed.', 'Put down weed-and-feed', 'Weed and feed in spring'],
    ['No bugs, weeds or disease', 'Dollarweed absent', 'Weeds: 0%'],
    ['Weeds: 0', 'Dollarweed but no longer present', 'Customer reported weeds. No weeds found.'],
    ['Checked for dollarweed but found none', 'Looked for clover but saw nothing', 'Dollarweed. We found none.'],
    ['No bugs or weeds', 'No issues with crabgrass', 'No bugs, no weeds'],
    ['Possible dollarweed?', 'Check for dollarweed', 'Might be sedge by the pump'],
    ['Weeds: torpedograss', 'Goosegrass weeds only', 'Weeds are mostly bermuda'],
  ])('names nothing: %s / %s / %s', (...notes) => notes.forEach((note) => expect(namedWeedKeys(note)).toEqual([])));
});

test('only known keys come off the wire', () => {
  expect(parseWeedKeys('sedge,<b>,dollarweed,sedge')).toEqual(['dollarweed', 'sedge']);
  expect(parseWeedKeys(undefined)).toEqual([]);
  expect(weedLabels(['poa', 'nope'])).toEqual(['annual bluegrass']);
});
