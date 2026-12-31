// The mosquito short form's rules: which visits, the tank from the yard, the note, and the record.
import { describe, expect, test } from 'vitest';
import shortForm from '../../../shared/mosquito-short-form.json';
import protocols from '../../../server/config/protocols.json';
import { isCounted, isMosquitoShortFormProfile, mosquitoRecord, protocolRows, readMosquitoNote, rowAmount, tankGallons, yardPatches } from './mosquito-short-form';

const CATALOG = shortForm.mixes.start.products.map(({ name }, i) => ({ id: `p${i}`, name }));
const [POLY, TEKKO, DUNK] = protocolRows(CATALOG, 'start', 6500);
const sprayed = (row, gallons, mixRate) => ({ ...row, sprayedGallons: gallons, totalAmount: String(gallons * mixRate) });

test('the plans and the one-time spray, never a misting system', () => {
  for (const [serviceKey, findingsType] of [['mosquito_monthly', null], ['mosquito_seasonal', undefined], ['mosquito_one_time', 'mosquito_event']]) expect(isMosquitoShortFormProfile({ serviceKey, findingsType })).toBe(true);
  for (const profile of [{ serviceKey: 'mosquito_misting_service' }, { serviceKey: 'mosquito_monthly', findingsType: 'flea' }, { serviceKey: null }, null]) expect(isMosquitoShortFormProfile(profile)).toBe(false);
});

test.each([['start', 1], ['bifenthrin', 6], ['polyzone', 7], ['none', 8]])('the %s mix is its protocol card’s own', (mix, visit) => {
  const card = protocols.mosquito.visits.find((item) => item.visit === visit);
  const { products, sqftPerGallon } = shortForm.mixes[mix];
  expect(products.filter((item) => item.flOzPerGallon).map((item) => item.name)).toEqual(card.completionDefaultProducts || []);
  for (const { name, flOzPerGallon } of products) {
    const rate = card.mixRates.find((item) => item.product === name);
    if (flOzPerGallon) expect(rate).toMatchObject({ perGallon: { amount: flOzPerGallon, unit: 'fl oz' }, sprayVolume: expect.stringContaining(`1 gal per ${sqftPerGallon.toLocaleString('en-US')} sq ft`) });
    else expect(rate.dose).toMatch(/^1 dunk/);
  }
});

test('a callback starts with no spray, and a plan’s single product takes a gallon per 1,000 sq ft', () => {
  const catalog = [...CATALOG, { id: 'cross', name: 'LESCO Crosscheck Plus' }];
  expect(protocolRows(catalog, 'callback').map((row) => [row.kind, row.active])).toEqual([['dunk', false]]);
  expect(tankGallons(1600, 'callback')).toBeNull();
  for (const [mix, name, totalAmount] of [['bifenthrin', 'LESCO Crosscheck Plus', 1.6], ['polyzone', 'Suspend Polyzone', 1.2]]) {
    const [spray, ...rest] = protocolRows(catalog, mix, 1600);
    expect([spray.name, rest.map((row) => row.kind)]).toEqual([name, ['dunk']]);
    expect(rowAmount(spray)).toEqual({ totalAmount, amountUnit: 'fl_oz' });
  }
});

test('amounts from the yard; none without a size', () => {
  expect([POLY.active, TEKKO.active, DUNK.active]).toEqual([true, true, false]);
  expect([tankGallons(6500), tankGallons(40), tankGallons(null), tankGallons(0)]).toEqual([4.3, null, null, null]);
  expect([POLY, TEKKO].map((row) => [row.plannedGallons, rowAmount(row)])).toEqual([[4.3, { totalAmount: 4.73, amountUnit: 'fl_oz' }], [4.3, { totalAmount: 4.3, amountUnit: 'fl_oz' }]]);
  expect(rowAmount({ ...DUNK, totalAmount: '2' })).toEqual({ totalAmount: 2, amountUnit: 'each' });
  // The PolyZone visit is 0.75 fl oz a gallon: the recorded ounces match the recorded rate.
  expect([1000, 3000].map((sqft) => rowAmount(protocolRows(CATALOG, 'polyzone', sqft)[0]).totalAmount)).toEqual([0.75, 2.25]);
  expect(rowAmount(protocolRows(CATALOG)[0])).toBeNull();
  for (const totalAmount of ['', '0', '-2']) for (const row of [POLY, DUNK]) expect(rowAmount({ ...row, totalAmount })).toBeNull();
  expect(protocolRows([{ id: 'x', name: 'Other' }])).toEqual([]);
  expect([isCounted({ name: 'In2Care Mosquito Station' }), isCounted({ name: 'Altosid 30 Day Briquets' }), isCounted({ name: 'LESCO Crosscheck Plus' })]).toEqual([true, true, false]);
});

test('the planned tank never puts down more than the mix allows for the yard', () => {
  for (const mix of ['start', 'bifenthrin', 'polyzone']) {
    const { products, sqftPerGallon } = shortForm.mixes[mix];
    const catalog = products.map(({ name }, i) => ({ id: `m${i}`, name }));
    for (let sqft = 150; sqft <= 12000; sqft += 10) {
      for (const row of protocolRows(catalog, mix, sqft).filter((item) => item.kind === 'tank')) {
        expect(Number(row.totalAmount)).toBeLessThanOrEqual((sqft / sqftPerGallon) * Number(row.mixRate) + 1e-9);
      }
    }
  }
});

test('another yard size moves the plan, never what was tapped or typed', () => {
  const tapped = sprayed(POLY, 2, 1.1);
  const typed = { ...TEKKO, totalAmount: '3', amountTyped: true };
  expect(yardPatches([POLY, tapped, DUNK], 3000)).toEqual({ [POLY.productId]: { plannedGallons: 2 } });
  expect(yardPatches([POLY, typed], '3000')).toEqual({ [POLY.productId]: { plannedGallons: 2, totalAmount: '2.2' }, [TEKKO.productId]: { plannedGallons: 2 } });
  expect(yardPatches([POLY], '')).toEqual({ [POLY.productId]: { plannedGallons: null, totalAmount: '' } });
});

describe('the note', () => {
  test.each([
    ['Sprayed the shrubs along the fence line and under the deck. Dumped two buckets and a plant saucer by the lanai.', ['Shrubs & ornamentals', 'Fence lines', 'Under decks'], ['Plant saucers', 'Buckets']],
    ['Treated the plant beds.', ['Shrubs & ornamentals'], []],
    ['Only sprayed the backyard, front yard was blooming. Drainage box is holding water, put a dunk in.', ['Backyard'], ['Drainage boxes']],
    ['Treated the front yard, back yard and lanai.', ['Front yard', 'Backyard', 'Lanai exterior'], []],
    ['Sprayed around the toys and buckets.', [], []],
    ['Didn’t spray the lanai. No standing water in the bird bath. Dumped nothing.', [], []],
    ['Will spray the shrubs next time. Recommend emptying the bird bath.', [], []],
    ['Dumped plant saucers. No standing water in buckets and bird baths.', [], ['Plant saucers']],
    ['No water in the buckets, toys, and bird baths.', [], []],
    ['No water in the buckets and dumped the bird bath.', [], ['Bird baths']],
    ['Dumped plant saucers. Will check for standing water in buckets and bird baths.', [], ['Plant saucers']],
    ['Will check for water in the buckets, toys, and bird baths.', [], []],
    ['Recommend keeping the buckets emptied and bird baths drained.', [], []],
    ['Buckets of water and bird baths should be dumped weekly.', [], []],
    ['Looked for water in the buckets and bird baths.', [], []],
    ['Found water in the buckets, toys and bird bath, couldn’t dump the drainage box.', [], ['Buckets', 'Toys', 'Bird baths']],
    ['Dumped the buckets and will check the bird baths next visit.', [], ['Buckets']],
    ['Sprayed around the toys, water in the wheelbarrow.', [], ['Wheelbarrow']],
    ['', [], []],
  ])('%s', (note, zones, sources) => {
    expect(readMosquitoNote(note)).toMatchObject({ zones, sources });
  });

  test('what the tech recommends is kept word for word; a word the report refuses is named', () => {
    expect(readMosquitoNote('Dumped a bucket. Recommend cleaning the back gutters.').advice).toEqual(['Recommend cleaning the back gutters.']);
    expect(readMosquitoNote('Recommend fogging until they are eliminated.')).toMatchObject({ advice: [], refused: 'eliminated' });
    expect(readMosquitoNote('Customer said we should use gate code 4417.').advice).toEqual([]);
  });
});

describe('the record', () => {
  const heard = readMosquitoNote('Sprayed the shrubs and the entryway. Dumped a bucket.');
  const base = { rows: [POLY, TEKKO], yardSqft: 6500, heard };

  test('a plan visit records the lane’s own findings, work and places', () => {
    const record = mosquitoRecord({ ...base, typed: false });
    expect(record).toMatchObject({
      structuredObservations: ['Removable standing water found'],
      protocolActionsCompleted: ['Directed barrier treatment', 'Standing water removed where practical'],
      areasServiced: ['Shrubs / landscape beds'],
    });
    expect(record).not.toHaveProperty('structuredFindings');
    expect(record.products[0]).toEqual({
      productId: POLY.productId, applicationMethod: 'foliar_spray', totalAmount: 4.73, amountUnit: 'fl_oz', rate: 1.1, rateUnit: 'fl_oz/gal',
      applicationArea: 'Shrubs / landscape beds', targets: ['Mosquitoes'], areaValue: 6500, areaUnit: 'sqft',
    });
  });

  test('tapped gallons record no yard size; a dunk is a larvicide in the water', () => {
    const { products, protocolActionsCompleted } = mosquitoRecord({ ...base, typed: false, rows: [sprayed(POLY, 2, 1.1), DUNK], heard: { ...heard, water: '' } });
    expect(products[0]).not.toHaveProperty('areaValue');
    expect(products[0].sprayedGallons).toBe(2);
    expect(products[1]).not.toHaveProperty('sprayedGallons');
    // Tapped, and the same as the yard's own number: still a measurement.
    expect(mosquitoRecord({ ...base, typed: false, rows: [sprayed(POLY, 4.3, 1.1)] }).products[0].sprayedGallons).toBe(4.3);
    // An amount the technician typed says nothing about the strength or the yard.
    const [typedAmount] = mosquitoRecord({ ...base, typed: false, rows: [{ ...POLY, totalAmount: '5', amountTyped: true }] }).products;
    expect(typedAmount.totalAmount).toBe(5);
    for (const field of ['rate', 'areaValue', 'sprayedGallons']) expect(typedAmount).not.toHaveProperty(field);
    // Worked out from the yard: a plan, not a measurement.
    expect(mosquitoRecord({ ...base, typed: false }).products[0]).not.toHaveProperty('sprayedGallons');
    expect(products[1]).toMatchObject({ applicationMethod: 'spot_treatment', totalAmount: 1, amountUnit: 'each', applicationArea: 'Standing-water source' });
    expect(protocolActionsCompleted).toEqual(['Directed barrier treatment', 'Larvicide applied to labeled water source']);
  });

  test('nothing sprayed or dumped is an inspection on either form', () => {
    const none = { ...base, rows: [], heard: { ...heard, water: 'none', sources: [] } };
    expect(mosquitoRecord({ ...none, typed: false })).toMatchObject({ products: [], areasServiced: [], protocolActionsCompleted: ['Inspection and source assessment only'], structuredObservations: ['No standing-water source found'] });
    expect(mosquitoRecord({ ...none, typed: true }).structuredFindings.values).toMatchObject({ standing_water: 'No', treatment_completed: 'Inspection only' });
  });

  test('the one-time spray is a typed record; water sources only when there was water', () => {
    expect(mosquitoRecord({ ...base, typed: true }).structuredFindings).toEqual({ type: 'mosquito_event', quoted: ['recommendations'], values: {
      standing_water: 'Yes', treatment_completed: 'Barrier treatment, Source reduction', treatment_zones: 'Shrubs & ornamentals, Entryways', breeding_sources: 'Buckets', source_reduction: 'Emptied standing water',
    } });
    expect(mosquitoRecord({ ...base, typed: true, heard: { ...heard, water: '', sources: [] } }).structuredFindings.values).not.toHaveProperty('standing_water');
  });
});

test.each([
  ['Dumped a bucket and sprayed the shrubs.', 'dumped'],
  ['Standing water by the shed.', 'found'],
  ['Found standing water in the birdbath. Emptied the sprayer.', 'found'],
  ['Found standing water in the birdbath. Cleaned the sprayer and emptied it.', 'found'],
  ['Found standing water in the birdbath. Drained the water from the tank.', 'found'],
  ['Found standing water in the birdbath. Dumped it.', 'dumped'],
  ['Standing water in the birdbath, emptied it.', 'dumped'],
  ['Found standing water by the shed and dumped the water.', 'dumped'],
  ['No standing water today.', 'none'],
  ['Sprayed the shrubs. Checked the yard and found no standing water.', 'none'],
  ['Recommend keeping buckets covered so there is no standing water.', ''],
  ['Customer said there was no standing water last week.', ''],
  ['Told them to make sure there is no standing water.', ''],
  ['Customer said there was standing water by the shed.', ''],
  ['Customer dumped the birdbath.', ''],
  ['Homeowner emptied the buckets. Sprayed the shrubs.', ''],
  ['Sprayed the shrubs.', ''],
  ['Dumped nothing.', ''],
])('standing water is what the note says, never a question: %s', (note, water) => {
  expect(readMosquitoNote(note).water).toBe(water);
});

test('a dunk beside "no standing water" claims neither', () => {
  const heard = readMosquitoNote('No standing water today.');
  const record = { rows: [POLY, DUNK], yardSqft: 6500, heard };
  expect(mosquitoRecord({ ...record, typed: true }).structuredFindings.values).not.toHaveProperty('standing_water');
  expect(mosquitoRecord({ ...record, typed: false }).structuredObservations).toEqual([]);
});
