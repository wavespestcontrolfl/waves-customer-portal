import { describe, expect, test } from 'vitest';
import {
  epaOf, readTermiteNote, rowAmount, strengthOf, termiteFindings, termiteProductKind, termiteProducts,
} from './termite-short-form';
import { PROJECT_TYPES } from '../../../server/services/project-types.js';

const TERMIDOR = { id: 'sc', name: 'Termidor SC', epa_reg_number: '7969-210', active_ingredient: 'Fipronil 9.1%' };
const FOAM = { id: 'foam', name: 'Termidor Foam', epa_reg_number: '499-563', active_ingredient: 'Fipronil 0.005%' };
const BORA = { id: 'bora', name: 'Bora-Care', epa_reg_number: '64405-1' };
const row = (product, extra = {}) => ({ product, productId: product.id, name: product.name, info: termiteProductKind(product), totalAmount: '', amountUnit: 'fl_oz', gallons: '', strength: '', epa: '', ...extra });
const NOTHING = { termite: '', evidence: [], areas: [], rodding: false };
const optionsOf = (key) => PROJECT_TYPES.termite_treatment.findingsFields.find((field) => field.key === key).options;

describe('the record', () => {
  test('a trench job: ounces, strength, EPA number and feet are worked out', () => {
    const visit = { work: 'trench', rows: [row(TERMIDOR, { gallons: '64' })], feet: '160', notice: 'Yes', heard: NOTHING };
    expect(termiteProducts(visit)).toEqual([{
      productId: 'sc', applicationMethod: 'soil_drench', totalAmount: 51.2, amountUnit: 'fl_oz', rate: 0.8, rateUnit: 'fl_oz/gal',
      applicationArea: '', targets: [], areaValue: 160, areaUnit: 'linear_ft',
    }]);
    expect(termiteFindings(visit)).toEqual({
      products_used: 'Termidor SC', epa_registration: '7969-210', gallons_or_amount: '64 gal', linear_feet_or_stations: '160 ft',
      treatment_method: 'Trenching', percent_solution: '0.06%', posted_notice: 'Yes',
    });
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
    expect(method('foam', [row(TERMIDOR, { gallons: '2' })])).toMatchObject({ treatment_method: 'Drill-and-inject' });
    expect(method('spot', [row(TERMIDOR, { gallons: '2' })])).toMatchObject({ treatment_method: 'Spot treatment' });
    expect(method('wood', [row(BORA, { totalAmount: '1', amountUnit: 'gal' })])).toMatchObject({ treatment_method: 'Wood treatment', percent_solution: '1:1 mix' });
    for (const work of ['foam', 'spot', 'wood']) expect(method(work, [row(FOAM, { totalAmount: '1' })])).not.toHaveProperty('linear_feet_or_stations');
    expect(method('trench', [row(TERMIDOR, { gallons: '2' })], { ...NOTHING, rodding: true }).treatment_method).toBe('Rodding');
    for (const work of ['trench', 'foam', 'spot', 'wood']) expect(optionsOf('treatment_method')).toContain(method(work, [row(FOAM)]).treatment_method);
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
      termite: 'Subterranean termites', evidence: ['Active shelter tubes', 'Wood damage observed'], areas: ['Foundation perimeter', 'Wall void'], rodding: false,
    });
    expect(read('Formosan subterranean. Rodded the foundation')).toMatchObject({ termite: 'Formosan subterranean termites', areas: ['Foundation perimeter'], rodding: true });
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

  test('rodding counts only when it was plainly done', () => {
    expect(read('Preventive treatment. No rodding needed.').rodding).toBe(false);
    expect(read('Might need rodding next visit.').rodding).toBe(false);
    expect(read('Should be rodded.').rodding).toBe(false);
    expect(read('Rodded the slab edge.').rodding).toBe(true);
  });

  test('a preventive visit never sits beside live evidence, which the server refuses', () => {
    expect(read('Preventive treatment, no activity seen.').evidence).toEqual(['Preventive treatment — no activity observed']);
    expect(read('Preventive treatment, no activity inside. Live termites at the patio.').evidence).toEqual(['Live termites observed']);
  });

  test('what the tech taps off is not recorded', () => {
    expect(readTermiteNote('Drywood termites. Foamed the wall void.', new Set(['Wall void', 'Drywood termites']))).toMatchObject({ termite: '', areas: [] });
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
