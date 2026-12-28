import { describe, expect, test } from 'vitest';
import {
  epaOf, labelGallons, readTermiteNote, rowAmount, strengthOf, termiteFindings, termiteProductKind, termiteProducts, withSoilMix,
} from './termite-short-form';
import { validateTypedFindings } from '../../../server/services/service-report/activity-indicators.js';
import { customerCopyViolations } from '../../../server/services/service-report/technician-report-copy.js';
import { inspectionFindings, readInspectionNote } from './termite-short-form';
import * as spoken from '../../../server/services/termite-visit-record.js';
import { PROJECT_TYPES } from '../../../server/services/project-types.js';

const TERMIDOR = { id: 'sc', name: 'Termidor SC', epa_reg_number: '7969-210', active_ingredient: 'Fipronil 9.1%' };
const FOAM = { id: 'foam', name: 'Termidor Foam', epa_reg_number: '499-563', active_ingredient: 'Fipronil 0.005%' };
const BORA = { id: 'bora', name: 'Bora-Care', epa_reg_number: '64405-1' };
const row = (product, extra = {}) => ({ product, productId: product.id, name: product.name, info: termiteProductKind(product), totalAmount: '', amountUnit: 'fl_oz', gallons: '', strength: '', epa: '', ...extra });
const NOTHING = { termite: '', evidence: [], areas: [], work: '' };
const optionsOf = (key) => PROJECT_TYPES.termite_treatment.findingsFields.find((field) => field.key === key).options;

describe('the record', () => {
  test('a trench job: ounces, strength, EPA number and feet are worked out', () => {
    const visit = { work: 'trench', rows: [row(TERMIDOR, { gallons: '64' })], feet: '160', depth: '1', notice: 'Yes', heard: NOTHING };
    expect(termiteProducts(visit)).toEqual([{
      productId: 'sc', applicationMethod: 'soil_drench', totalAmount: 51.2, amountUnit: 'fl_oz', rate: 0.8, rateUnit: 'fl_oz/gal',
      applicationArea: '', targets: [], areaValue: 160, areaUnit: 'linear_ft',
    }]);
    expect(termiteFindings(visit)).toEqual({
      products_used: 'Termidor SC', epa_registration: '7969-210', gallons_or_amount: '64 gal', linear_feet_or_stations: '160 ft',
      treatment_method: 'Trenching', treatment_depth_ft: '1', trench_size: '6 in wide × 6 in deep', percent_solution: '0.06%', posted_notice: 'Yes',
    });
  });

  test('a stronger soil mix is recorded as mixed; other work and products keep their usual strength', () => {
    const NAVIGATOR = { id: 'nav', name: 'Navigator SC', epa_reg_number: '93182-23' };
    const at = (product, work, soilStrength) => {
      const rows = [withSoilMix(row(product, { gallons: '10', soilStrength }), work)];
      const visit = { work, rows, feet: '25', depth: '1', notice: 'Yes', heard: NOTHING };
      return [termiteProducts(visit)[0].rate, termiteProducts(visit)[0].totalAmount, termiteFindings(visit).percent_solution];
    };
    expect(at(NAVIGATOR, 'trench', undefined)).toEqual([0.8, 8, '0.06%']);
    expect(at(NAVIGATOR, 'trench', '0.09%')).toEqual([1.2, 12, '0.09%']);
    expect(at(TERMIDOR, 'rod', '0.125%')).toEqual([1.6, 16, '0.125%']);
    expect(at({ id: 'x', name: 'Gharda fipronil', epa_reg_number: '93182-23' }, 'trench', '0.125%')).toEqual([1.6, 16, '0.125%']);
    for (const work of ['drill', 'foam', 'spot', 'wood']) expect(at(NAVIGATOR, work, '0.125%')).toEqual([0.8, 8, '0.06%']);
    expect(at({ id: 'p', name: 'Talstar P' }, 'trench', '0.125%')).toEqual([1, 10, '0.06%']);
  });

  test('gallons are 4 per 10 ft for each foot of depth, and wait for the feet and the depth', () => {
    const visit = { work: 'trench', feet: '160', depth: '1' };
    expect(labelGallons(visit)).toBe(64);
    expect(labelGallons({ ...visit, depth: '2', trenchDepth: '6' })).toBe(128);
    for (const gap of [{ depth: '' }, { feet: '' }, { work: 'drill' }]) expect(labelGallons({ ...visit, ...gap })).toBeNull();
  });

  test('two products each keep their own numbers, and foam in a trench job is recorded as foam', () => {
    const visit = { work: 'trench', rows: [row(TERMIDOR, { gallons: '10' }), row(FOAM, { totalAmount: '20' })], feet: '25', notice: 'Yes', heard: NOTHING };
    expect(termiteProducts(visit).map((p) => [p.applicationMethod, p.totalAmount, p.areaValue])).toEqual([['soil_drench', 8, 25], ['foam', 20, undefined]]);
    expect(termiteFindings(visit)).toMatchObject({
      percent_solution: '0.06% (Termidor SC); 0.005% (Termidor Foam)', epa_registration: '7969-210 (Termidor SC); 499-563 (Termidor Foam)',
      gallons_or_amount: '10 gal; 20 fl oz Termidor Foam',
    });
  });

  test('foam, drilled liquid, spot and wood work send no feet', () => {
    const method = (work, rows, heard = NOTHING) => termiteFindings({ work, rows, feet: '99', notice: 'Not applicable', heard });
    expect(method('foam', [row(FOAM, { totalAmount: '20' })])).toMatchObject({ treatment_method: 'Foam / void injection' });
    expect(method('drill', [row(TERMIDOR, { gallons: '2' })])).toMatchObject({ treatment_method: 'Drill-and-inject' });
    expect(method('spot', [row(TERMIDOR, { gallons: '2' })])).toMatchObject({ treatment_method: 'Spot treatment' });
    expect(method('wood', [row(BORA, { totalAmount: '1', amountUnit: 'gal' })])).toMatchObject({ treatment_method: 'Wood treatment', percent_solution: '1:1 mix' });
    for (const work of ['drill', 'foam', 'spot', 'wood']) expect(method(work, [row(FOAM, { totalAmount: '1' })])).not.toHaveProperty('linear_feet_or_stations');
    const rod = method('rod', [row(TERMIDOR, { gallons: '2' })]);
    expect(rod).toMatchObject({ treatment_method: 'Rodding', linear_feet_or_stations: '99 ft' });
    expect(rod).not.toHaveProperty('trench_size');
    for (const work of ['trench', 'rod', 'drill', 'foam', 'spot', 'wood']) expect(optionsOf('treatment_method')).toContain(method(work, [row(FOAM)]).treatment_method);
  });

  test('an unknown product has no strength or EPA number until the tech types it', () => {
    const mystery = row({ id: 'x', name: 'New Termiticide' });
    expect([strengthOf(mystery), epaOf(mystery), rowAmount(mystery)]).toEqual(['', '', null]);
    const typed = { ...mystery, strength: ' 0.05% ', epa: '1-2', totalAmount: '3' };
    expect([strengthOf(typed), epaOf(typed), rowAmount(typed)]).toEqual(['0.05%', '1-2', { totalAmount: 3, amountUnit: 'fl_oz' }]);
  });
});

describe('the note', () => {
  const read = (note) => readTermiteNote(note);

  test('reads the type, evidence and treated areas a tech plainly states', () => {
    expect(read('Trenched around the whole house for subterranean termites, foamed the wall void. Active mud tubes by the garage, wood damage in the attic.')).toEqual({
      termite: 'Subterranean termites', evidence: ['Active shelter tubes', 'Wood damage observed'], areas: ['Foundation perimeter', 'Wall void'], work: '',
    });
    expect(read('Formosan subterranean. Rodded the foundation')).toMatchObject({ termite: 'Formosan subterranean termites', areas: ['Foundation perimeter'] });
  });

  test.each([
    ['No drywood termites. Trenched the house.', ''],
    ['Drywood was ruled out.', ''],
    ['Possibly subterranean, hard to tell.', ''],
    ['Not sure if drywood or subterranean.', ''],
    ['Drywood in the attic and subterranean at the garage.', ''],
    ['Trenched the house.', ''],
    ['Not drywood, subterranean.', ''],
    ['Not drywood but subterranean.', 'Subterranean termites'],
    ['No activity, preventive treatment.', 'Unknown / preventive'],
    ['Preventive treatment, no activity.', 'Unknown / preventive'],
  ])('termite type from %j', (note, termite) => { expect(read(note).termite).toBe(termite); });

  test.each([
    ['Rodded the foundation.', 'rod'],
    ['Foamed the wall void.', 'foam'],
    ['Trenched the house and foamed the wall void.', ''],
    ['Didn’t trench the back wall.', ''],
    ['Recommend trenching around the foundation.', ''],
    ['Treated the garage.', ''],
    ['Spot treated the garage for drywood termites.', 'spot'],
    ['Did a spot treatment at the slab edge.', 'spot'],
    ['Applied a wood treatment to the attic framing.', 'wood'],
    ['Treated the exposed framing in the attic.', 'wood'],
    ['Injected foam in the wall void.', 'foam'],
    ['Recommend a spot treatment next visit.', ''],
    ['Previous wood treatment in the attic.', ''],
    ['Trenched the front and spot treated the garage.', ''],
  ])('how it went in is what the note plainly says, one way only: %s', (note, work) => {
    expect(read(note).work).toBe(work);
  });

  test('denied, unclear and only-seen mentions stay blank', () => {
    expect(read('No live termites. Mud tubes by the garage. No wood damage.')).toMatchObject({ evidence: [], areas: [] });
    expect(read('Treated the crawlspace. Did not treat the attic. Couldn’t get to the plumbing.').areas).toEqual(['Crawlspace']);
    expect(read('Inactive tubes at the wall').evidence).toEqual(['Inactive shelter tubes']);
    expect(read('')).toEqual(NOTHING);
  });

  test('a denial carries along a comma list, until the next statement', () => {
    expect(read('No live termites, frass, or wood damage.').evidence).toEqual([]);
    expect(read('No live termites, frass or wood damage seen.').evidence).toEqual([]);
    expect(read('Did not treat the attic, garage, or crawlspace.').areas).toEqual([]);
    expect(read('No live termites, found frass, treated the garage.')).toMatchObject({ evidence: ['Frass / pellets'], areas: ['Garage / slab edge'] });
  });

  test.each([
    'Recommend treating the attic.', 'Recommended the attic be treated, garage too.', 'Attic should be treated.', 'Will treat the attic next visit.',
    'Attic needs to be foamed.', 'Attic was previously treated.', 'Treated the attic last year.', 'Quoted attic to be sprayed.',
  ])('advice, plans and earlier work are not this visit: %j', (extra) => {
    expect(read(`Trenched the foundation. ${extra}`).areas).toEqual(['Foundation perimeter']);
    expect(read(`Trenched the foundation, ${extra}`).areas).toEqual(['Foundation perimeter']);
  });

  test.each([
    'inspected the attic', 'checked the attic', 'measured the attic', 'cleared debris from the attic', 'customer asked about the attic',
    'found the attic clear', 'never treated the attic',
  ])('another action beside a treatment is not a treated area: %j', (action) => {
    for (const joined of [`Trenched the foundation, ${action}.`, `Trenched the foundation and ${action}.`, `Trenched the foundation, ${action}, garage.`]) {
      expect(read(joined).areas, joined).toEqual(['Foundation perimeter']);
    }
  });

  test('places listed after a treatment all count', () => {
    expect(read('Treated the attic, the garage and back crawlspace, then foamed the wall void.').areas).toEqual(['Garage / slab edge', 'Wall void', 'Attic framing', 'Crawlspace']);
    expect(read('Never treated the attic and garage.').areas).toEqual([]);
    expect(read('Trenched the foundation after inspecting the attic.').areas).toEqual(['Foundation perimeter']);
  });

  test.each([
    'Live termites last year.', 'Watch for swarmers next spring.', 'Checked for frass.', 'Customer reported swarmers.', 'Explained what frass looks like.',
  ])('evidence only looked for, reported or from another day stays blank: %j', (note) => { expect(read(note).evidence).toEqual([]); });

  test('what was found today counts beside a later plan', () => {
    expect(read('Found live termites and will return next month. Previous treatment holes in the slab.').evidence).toEqual(['Live termites observed', 'Previous treatment evidence']);
    expect(read('Treated for subterranean termites and scheduled a follow-up.').termite).toBe('Subterranean termites');
    expect(read('Was treated for drywood last year.').termite).toBe('');
  });

  test('a preventive visit never sits beside live evidence, which the server refuses', () => {
    expect(read('Preventive treatment, no activity seen.').evidence).toEqual(['Preventive treatment — no activity observed']);
    expect(read('Preventive treatment, no activity inside. Live termites at the patio.').evidence).toEqual(['Live termites observed']);
  });

  test('every value it can read is one the typed form accepts', () => {
    const all = read('Formosan. Live termites, active tubes, inactive tubes, wood damage, swarmers, frass, previous treatment. Treated the foundation, exterior perimeter, garage, slab penetrations, plumbing, expansion joints, wall void, attic, crawlspace, exposed wood.');
    expect(all.evidence).toHaveLength(7);
    expect(all.areas).toHaveLength(10);
    for (const name of all.evidence) expect(optionsOf('termite_evidence')).toContain(name);
    for (const name of all.areas) expect(optionsOf('areas_treated')).toContain(name);
    expect(optionsOf('target_termite')).toEqual(expect.arrayContaining([all.termite, 'Unknown / preventive', 'Drywood termites', 'Subterranean termites']));
  });
});

describe('termite inspection note and record', () => {
  const looked = (note) => readInspectionNote(note).areas;

  test('the places the tech looked, listed or named one by one', () => {
    expect(looked('Walked the outside, the garage and under the sinks. No tubes or damage.')).toEqual(['Outside of the home', 'Garage', 'Plumbing']);
    expect(looked('Checked the outside, garage and attic. Live subterranean termites on the back garage wall.')).toEqual(['Outside of the home', 'Garage', 'Attic']);
    expect(looked('Went around the house, then inspected the crawl space and eaves.')).toEqual(['Outside of the home', 'Crawlspace', 'Eaves / soffits']);
    expect(looked('Looked inside the garage.')).toEqual(['Garage']);
    expect(looked('')).toEqual([]);
  });

  test.each([
    'Couldn’t get into the attic.', 'Did not inspect the attic.', 'Attic was not checked.', 'Haven’t checked the attic.', 'Never checked the attic.',
    'Recommend having the attic checked.', 'Will check the attic next visit.', 'Attic was inspected last year.', 'Customer saw swarmers in the attic.', 'Attic is decked over.',
  ])('a place not looked at today stays blank: %j', (extra) => {
    expect(looked(`Checked the garage. ${extra}`)).toEqual(['Garage']);
    expect(looked(`Checked the garage, ${extra}`)).toEqual(['Garage']);
  });

  test('checked all but one place leaves that one out', () => {
    expect(looked('Checked the garage but not the attic.')).toEqual(['Garage']);
    expect(looked('Checked everything except the attic.')).toEqual([]);
  });

  test('what was found and what is recommended are quoted for the report, run together or not', () => {
    const lines = { found: ['Live tubes on the back garage wall.'], advice: ['Recommend a liquid treatment.'] };
    expect(readInspectionNote('Checked the garage. Live tubes on the back garage wall. Recommend a liquid treatment.')).toMatchObject(lines);
    expect(readInspectionNote('live tubes on the back garage wall and I recommend a liquid treatment')).toMatchObject(lines);
    expect(readInspectionNote('Live tubes on the back garage wall and we’d recommend a liquid treatment')).toMatchObject(lines);
    // A "not" stays with its verb.
    for (const no of ['I don’t recommend treating the attic', 'We do not really recommend treating the attic', 'Would not recommend treating the attic',
      'We are not going to recommend treatment', 'We wouldn’t at this point in time recommend treatment', 'There is nothing to recommend', 'If tubes come back we recommend treatment', 'No tubes in the attic, I recommend a yearly check']) expect(readInspectionNote(`${no}.`).advice).toEqual([`${no}.`]);
    expect(readInspectionNote('Annual inspections recommended. Mulch should be pulled back.').advice).toEqual(['Annual inspections recommended.', 'Mulch should be pulled back.']);
    const record = (result) => inspectionFindings({ notice: 'Yes', heard: { areas: [], result, termite: 'Drywood', notChecked: 'None', ...lines } });
    expect(record('Active infestation')).toMatchObject({ infestation_extent: lines.found[0], treatment_recommendation: lines.advice[0] });
    expect(record('No activity')).not.toHaveProperty('infestation_extent');
    // Every line shown is sent, however long the note.
    const found = Array.from({ length: 40 }, (_, i) => `Old tubes on stud ${i + 1} of the garage wall.`);
    expect(inspectionFindings({ notice: 'Yes', heard: readInspectionNote(found.join(' ')) }).infestation_extent).toBe(found.join(' '));
    expect(record('No activity')).toHaveProperty('treatment_recommendation');
  });

  test.each([
    'Customer told me about termites last year.', 'Gate code 4545, tubes by the gate.', 'Recommend using the lockbox next time.', 'Termites are gone.', 'Recommend calling 9415550100.',
  ])('never quoted on the report: %j', (note) => { expect(readInspectionNote(note)).toMatchObject({ found: [], advice: [] }); });

  test('a line with a word the server refuses is left off, and the word is named', () => {
    for (const [note, refused] of [
      ['Active infestation in the garage wall.', 'infestation'], ['Recommend a non-toxic treatment.', 'toxic'], ['Recommend something safe for pets.', 'safe'], ['Termites are gone.', 'gone'],
    ]) expect(readInspectionNote(note)).toMatchObject({ found: [], advice: [], refused });
    expect(readInspectionNote('Old tubes on the wall. It was dangerous getting up there.')).toMatchObject({ found: ['Old tubes on the wall.'], refused: '' });
  });

  test('every line it quotes passes the server’s own customer-copy screen', () => {
    for (const line of ['Live termites behind the water heater.', 'Damage to two studs.', 'Recommend trenching around the foundation.', 'Mulch should be pulled back.', 'Swarmers and wings on the lanai.']) {
      const { found, advice } = readInspectionNote(line);
      expect([...found, ...advice]).toEqual([line]);
      expect(customerCopyViolations(line)).toEqual([]);
    }
  });

  test.each([
    ['Live termites in the wall, recommend treatment. Checked everywhere.', 'Active infestation'],
    ['No live termites found, old damage only. Checked everywhere.', 'Old / inactive damage'],
    ['No live termites but old damage in the attic.', 'Old / inactive damage'],
    ['No termites found, recommend yearly inspection.', 'No activity'],
    ['No live termites, old damage, or frass.', 'No activity'],
    // The sentence leaves these open, so the tech is asked.
    ['No live termites, old damage in the garage.', ''],
    ['No drywood termites, live subterranean termites in the garage.', ''],
    ['No live termites except in the garage. Checked everywhere.', ''],
    ['Old damage in the attic. No live termites, except in the garage.', ''],
    ['Customer said live termites in the garage. No live termites found. Checked everywhere.', 'No activity'],
    ['Customer said live termites in the garage, but I found no live termites.', 'No activity'],
    ['Old damage was not found. No live termites found. Checked everywhere.', 'No activity'],
    ['Live termites found yesterday. No termites found today. Checked everywhere.', 'No activity'],
    ['Live termites found in October. No termites found.', 'No activity'],
    ['Live termites found yesterday. Checked everywhere.', ''],
    ['Old damage was ruled out. No live termites found.', 'No activity'],
    ['Old damage in the attic. No live termites found.', 'Old / inactive damage'],
    ['Customer said live termites in the garage and old damage in the attic.', ''],
    ['Customer reported swarmers. Found live termites in the garage.', 'Active infestation'],
    ['No termites found, checked everywhere except the attic.', 'No activity'],
  ])('advice or a second finding in the same sentence: %j', (note, result) => { expect(readInspectionNote(note).result).toBe(result); });

  test.each([
    ['No live termites found. Checked everywhere, attic excluded because insulation blocked it.', 'Checked everywhere, attic excluded because insulation blocked it.'],
    ['Checked everywhere. Skipped the attic, no hatch.', 'Skipped the attic, no hatch.'],
    ['Checked everywhere except the attic, boxes in the way.', 'Checked everywhere except the attic, boxes in the way.'],
    ['Checked everything but the crawlspace.', 'Checked everything but the crawlspace.'],
    ['Checked everywhere. No areas were excluded.', 'None'],
    ['No live termites found, checked everywhere.', 'None'],
    ['No live termites found and inspected all areas.', 'None'],
    ['No live termites found, checked everywhere, recommend a yearly inspection.', 'None'],
    ['No live termites found, not everything was checked.', ''],
    ['Last visit, checked everywhere.', ''],
    ['No live termites found. Customer said they checked everywhere.', ''],
    ['Checked everywhere, customer said thanks.', 'None'],
    ['No live termites found. Could not inspect attic last visit. Checked everywhere today.', 'None'],
    ['Attic still not accessible, same as last visit.', 'Attic still not accessible, same as last visit.'],
    ['Could not inspect the attic, will check it next visit. Checked everywhere.', 'Could not inspect the attic, will check it next visit.'],
    ['Checked everywhere. No live termites except in the garage.', 'None'],
  ])('a place left out is never reported as checked: %j', (note, notChecked) => { expect(readInspectionNote(note).notChecked).toBe(notChecked); });

  test('what a customer or an earlier visit covers is not in this visit\'s areas or finds', () => {
    const heard = readInspectionNote('Customer said they inspected the attic. Live termites in the attic last visit. Inspected the garage, live termites there.');
    expect(heard.areas).toEqual(['Garage']);
    expect(heard.found.join(' ')).not.toContain('last visit');
  });

  test('every result and termite type is one the typed form accepts', () => {
    const accepted = (values) => validateTypedFindings({ type: 'termite_inspection', values, expectedType: 'termite_inspection', enforceRequired: true });
    for (const [note, activity_status, termite_type, areas_not_inspected] of [
      ['No termites. Checked everywhere.', 'No activity', 'None observed', 'None'],
      ['Termite inspection. Nothing found, no signs of drywood. Checked everywhere.', 'No activity', 'None observed', 'None'],
      ['Old damage on the fascia, no live termites. Checked everything.', 'Old / inactive damage', 'Unknown', 'None'],
      ['Old drywood pellets in the garage. Couldn’t get into the attic, no hatch.', 'Old / inactive damage', 'Drywood', 'Couldn’t get into the attic, no hatch.'],
      ['Live Formosan subterranean termites in the wall. Checked everywhere.', 'Active infestation', 'Formosan', 'None'],
      ['Old damage by the door and active tubes in the garage. Subterranean termites. Checked everywhere.', 'Active infestation', 'Eastern subterranean', 'None'],
      ['Live dampwood termites. Checked everywhere.', 'Active infestation', 'Dampwood', 'None'],
    ]) {
      const values = inspectionFindings({ notice: 'Yes', heard: readInspectionNote(note) });
      expect({ note, ...values }).toMatchObject({ note, activity_status, termite_type, areas_not_inspected });
      expect(accepted(values)).toEqual({ ok: true, errors: [], missing: [] });
    }
  });

  test.each([
    'Tubes on the wall.', 'No termites in the garage, possible activity in the attic.', 'No live termites. Damage on the door frame.', 'Not sure if the tubes are active.',
    'Looked for live termites.', 'No termites last year.', 'Swarmers on the lanai.', 'Might be old damage.', 'Recommend checking for live termites.', 'Checked the garage.', '',
  ])('what was found stays blank when the note leaves it open: %j', (note) => { expect(readInspectionNote(note).result).toBe(''); });

  test.each(['Checked the garage and attic.', 'Checked everywhere except the attic.', 'Will check everywhere next time.', 'Did not look at everything.', ''])('“checked everywhere” is never assumed: %j', (note) => {
    expect(readInspectionNote(note).notChecked).not.toBe('None');
  });
});

// A visit finished from the glasses is worked out on the server (termite-visit-record.js): it must record what this form would.
describe('the spoken finish records the same treatment', () => {
  const NAVIGATOR = { id: 'nav', name: 'Navigator SC', epa_reg_number: '93182-23' };
  const PRODUCTS = [TERMIDOR, FOAM, BORA, NAVIGATOR, { id: 'x', name: 'Gharda fipronil', epa_reg_number: '93182-23' }, { id: 'l', name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120' }, { id: 'p', name: 'Talstar P 1 gal', epa_reg_number: '279-3206' }, { id: 'u', name: 'New Termiticide', epa_reg_number: '1-2' }];
  const bare = ({ trench_size, ...values }) => values; // the spoken finish records no trench size he did not say

  test.each(['trench', 'rod', 'drill', 'foam', 'spot', 'wood'])('%s: strength, ounces, application and findings', (work) => {
    for (const strength of [undefined, '0.09%', '0.125%']) {
      const rows = PRODUCTS.map((product) => withSoilMix(row(product, { gallons: '48', totalAmount: '20', soilStrength: strength }), work));
      const products = rows.map(({ product, info }) => {
        const said = spoken.termiteProduct(product, work, strength);
        expect(said).toEqual(info);
        return { row: product, amount: 20, unit: 'fl_oz', mix: said.kind === 'mix' ? { ...said, gallons: 48 } : null };
      });
      const heard = { termite: 'Drywood termites', evidence: ['Frass / pellets'], areas: ['Attic framing'] };
      expect(rows.map(({ product }) => spoken.termiteApplication(product, work))).toEqual(termiteProducts({ work, rows, feet: '120', heard }).map((line) => line.applicationMethod));
      for (const at of rows.keys()) {
        const visit = { work, feet: 120, depth: 1, strength, notice: true, ...heard, products: [products[at]] };
        expect(bare(spoken.termiteValues(visit))).toEqual(bare(termiteFindings({ work, rows: [rows[at]], feet: '120', depth: '1', notice: 'Yes', heard })));
      }
    }
  });

  test('the same gallons for the feet and depth', () => {
    for (const [feet, depth] of [[120, 1], [87, 1.5], [33, 2]]) expect(spoken.soilGallons(feet, depth)).toBe(labelGallons({ work: 'trench', feet, depth }));
  });
});
