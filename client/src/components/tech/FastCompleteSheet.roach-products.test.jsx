// @vitest-environment jsdom
// The products of a cockroach visit (owner 2026-12-26): one tank inside, its strength by how bad the infestation is, the optional ones off.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ROACH_CATALOG, ROACH_VISITS } from '../../dev-preview/roach-visits';
import { keepVisitPick, keepVisitRates, visitPicks } from '../../lib/visit-rates';
import { amountIn, isOnVisit, productLine, tapGallons, tapProduct } from './productLinesTestKit';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));

import FastCompleteSheet from './FastCompleteSheet';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const ANTAPEX = 'Atticus Antapex WSG';
const GENTROL = 'Gentrol IGR';
const GEL = 'Advion Evolution Cockroach Gel Bait';
const GRANULE = 'Advion Insect Granule';
const CROSSCHECK = 'LESCO Crosscheck Plus';
const SURFACTANT = 'LESCO 90/10 Nonionic Surfactant';

const said = (list, name) => list.map((item) => ({ ...(typeof item === 'string' ? { [name]: item } : item), quote: 'as said' }));
const facts = (areas, findings) => ({ areas: said(areas, 'area'), findings: said(findings) });
const LANE_FACTS = {
  fireant: facts(['Front lawn'], [{ group: 'fire_ant_evidence', value: 'Active mounds observed' }]),
  wasp: facts(['Eaves / soffit'], [{ group: 'stinging_insect_identification', value: 'Yellowjacket' }, { group: 'nest_type', value: 'Enclosed structural void' }, { group: 'nest_activity', value: 'Active' }]),
};

// Each visit has its own id: the feet around a home are kept by visit.
let visits = 0;
async function openVisit(key, { feet = 215, pestBand = null, homeSqft = null, lawnSqft = null, cardRates = null, mixed = null, picked = null } = {}) {
  const { serviceType, serviceKey, typedType, defaults, schema, laneKey = null } = ROACH_VISITS[key];
  visits += 1;
  const id = `svc-roach-${visits}`;
  if (mixed) keepVisitRates(id, mixed, true);
  if (picked) keepVisitPick(id, 'pest', ROACH_CATALOG.find((product) => product.name === picked).id);
  const visit = { id, customerName: 'Pat Jones', customerId: 'cust-1', propertyId: 'prop-1', serviceType, serviceKey, scheduledDate: '2026-12-28', address: { line1: '123 Main St' }, status: 'confirmed' };
  const bodies = [];
  const answers = [
    ['/pest-recap/context', { ok: true, eligible: false, lane: laneKey, typedType, service: visit, products: ROACH_CATALOG, propertySizedAutofill: true, dosageHints: { linearFtPerimeter: feet, pestBand, homeSqft, lawnSqft }, topchoiceYearly: { count: 0, eligible: true, eligibleHigh: true } }],
    ['/default-products', cardRates ? { ...defaults, cardRates } : defaults],
    ['/tech-rating-allowed', { allowed: false }],
    ['/tech-tips', { available: false }],
    ['/blog-posts', { available: false, posts: [] }],
    ['/photos', { photos: [] }],
    ['/treatment-zone', { enabled: true, treatmentZone: null }],
    ['/typed-facts', { available: true, status: 'read', type: typedType, values: { activity_level: 'Heavy', areas_treated: 'Kitchen' }, heard: {}, unclearFields: [] }],
    ['/lane-facts', { available: true, status: 'read', lane: laneKey, unclearGroups: [], ...LANE_FACTS[key] }],
    ['/generate-report', { report: 'WHAT WE FOUND\nRoaches.\n\nWHAT WE DID AND WHY\nWe treated the kitchen.' }],
    ['/complete', { success: true }],
  ];
  const request = async (path, options) => {
    if (path.endsWith('/complete')) bodies.push(JSON.parse(options.body));
    return answers.find(([ending]) => path.split('?')[0].endsWith(ending))?.[1] || {};
  };
  const service = { id, customerName: 'Pat Jones', serviceType, address: '123 Main St', timeLabel: '9:00 AM', reportFlow: true, laneFlow: Boolean(laneKey), laneKey, typedFlow: !laneKey, typedType, typedSchema: schema, traceEligible: false };
  render(<FastCompleteSheet service={service} request={request} onClose={() => {}} onCompleted={() => {}} />);
  await screen.findByRole('button', { name: 'Generate AI report' }, { timeout: 10000 });
  return { bodies, id };
}

const tapIn = (name, label) => fireEvent.click(within(productLine(name)).getByRole('button', { name: label }));
const shows = (name, text) => expect(within(productLine(name)).getByText(text)).toBeTruthy();
const isMixed = (label) => within(productLine(ANTAPEX)).getByRole('button', { name: label }).getAttribute('aria-pressed') === 'true';
const hasGallons = (name) => !!within(productLine(name)).queryByRole('group', { name: 'Gallons sprayed' });

async function sentProducts({ bodies }) {
  fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Heavy roaches in the kitchen.' } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(false), { timeout: 10000 });
  fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
  const send = await screen.findByRole('button', { name: 'Send and finish' }, { timeout: 10000 });
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);
  await waitFor(() => expect(bodies).toHaveLength(1));
  return Object.fromEntries(bodies[0].products.map((row) => [row.productId, row]));
}

describe('a German roach cleanout', () => {
  test('one tap on the gallons fills both products of the tank, and both go on the record', async () => {
    const sheet = await openVisit('german');
    shows(GENTROL, 'Same tank');
    shows(GENTROL, '1 fl oz per gallon');
    expect(hasGallons(GENTROL)).toBe(false);
    expect(isOnVisit(GEL)).toBe(false);
    expect(screen.queryByLabelText(/Feet around home/)).toBeNull();
    tapGallons(ANTAPEX, '2');
    shows(ANTAPEX, '2 gal · 20 g');
    shows(GENTROL, '2 gal · 2 fl oz');
    const sent = await sentProducts(sheet);
    expect(Object.keys(sent).sort()).toEqual(['antapex', 'gentrol']);
    expect(sent.antapex).toMatchObject({ totalAmount: 20, amountUnit: 'g', applicationMethod: 'spot_treatment' });
    expect(sent.gentrol).toMatchObject({ totalAmount: 2, amountUnit: 'fl_oz', applicationMethod: 'spot_treatment' });
  });

  test('the infestation sets Antapex at 10, 20 or 30 g per gallon, before or after the gallons; Gentrol stays at its one label rate', async () => {
    const sheet = await openVisit('german');
    tapIn(ANTAPEX, '20 g');
    expect(isMixed('20 g')).toBe(true);
    tapGallons(ANTAPEX, '2');
    shows(ANTAPEX, '2 gal · 40 g');
    shows(GENTROL, '2 gal · 2 fl oz');
    tapIn(ANTAPEX, '30 g');
    shows(ANTAPEX, '2 gal · 60 g');
    shows(GENTROL, '2 gal · 2 fl oz');
    const sent = await sentProducts(sheet);
    expect(sent.antapex).toMatchObject({ totalAmount: 60, amountUnit: 'g', rate: 30 });
    expect(sent.gentrol).toMatchObject({ totalAmount: 2, amountUnit: 'fl_oz', rate: 1 });
  });

  test('a sixteenth of the 1-gallon sprayer is one tap (owner 2026-12-28), and Gentrol follows it', async () => {
    const sheet = await openVisit('german');
    tapIn(ANTAPEX, '30 g');
    tapGallons(ANTAPEX, '1/16');
    shows(ANTAPEX, '1/16 gal · 1.88 g');
    const sent = await sentProducts(sheet);
    expect(sent.antapex).toMatchObject({ totalAmount: 1.875, amountUnit: 'g', rate: 30, sprayedGallons: 0.0625 });
    expect(sent.gentrol).toMatchObject({ totalAmount: 0.063, amountUnit: 'fl_oz', rate: 1, sprayedGallons: 0.0625 });
  });

  test('an optional product picked with Use in Diagnose starts on; tapped off, it is forgotten', async () => {
    const { id } = await openVisit('german', { picked: GEL });
    await waitFor(() => expect(isOnVisit(GEL)).toBe(true));
    expect(visitPicks(id, 'pest')).toHaveLength(1);
    tapProduct(GEL);
    expect(isOnVisit(GEL)).toBe(false);
    expect(visitPicks(id, 'pest')).toEqual([]);
  });

  test('a typed amount stays when the level changes, and its gallons are worked out again', async () => {
    await openVisit('german');
    fireEvent.change(amountIn(productLine(ANTAPEX)), { target: { value: '25' } });
    shows(ANTAPEX, '2½ gal · 25 g');
    tapIn(ANTAPEX, '20 g');
    shows(ANTAPEX, '1¼ gal · 25 g');
    shows(GENTROL, '1¼ gal · 1.25 fl oz');
    expect(isMixed('20 g')).toBe(true);
  });

  test('a product taken off stays off when the gallons change, and takes the tank\'s gallons when it comes back', async () => {
    await openVisit('german');
    tapProduct(GENTROL);
    tapGallons(ANTAPEX, '1');
    expect(isOnVisit(GENTROL)).toBe(false);
    tapIn(ANTAPEX, '20 g');
    tapProduct(GENTROL);
    shows(GENTROL, '1 gal · 1 fl oz');
    // With Antapex off, Gentrol asks the gallons itself. It has no level.
    tapProduct(ANTAPEX);
    expect(hasGallons(GENTROL)).toBe(true);
    expect(within(productLine(GENTROL)).queryByRole('group', { name: 'Mix per gallon' })).toBeNull();
  });

  test('the gel is one tap and its grams', async () => {
    const sheet = await openVisit('german');
    tapGallons(ANTAPEX, '1');
    tapProduct(GEL);
    shows(GEL, '0.5 g per spot');
    fireEvent.change(amountIn(productLine(GEL)), { target: { value: '12' } });
    expect((await sentProducts(sheet)).gel).toMatchObject({ totalAmount: 12, amountUnit: 'g', applicationMethod: 'bait_placement' });
  });
});

describe('the other cockroach visits', () => {
  test('palmetto bugs: Crosscheck is planned for the home at the house strength, the granules in pounds at their rate', async () => {
    const sheet = await openVisit('palmetto');
    shows(CROSSCHECK, '0.625 fl oz per gallon');
    shows(CROSSCHECK, '1¾ gal · 1.09 fl oz');
    shows(GRANULE, '2.3 lb per 1,000 sq ft');
    expect(isOnVisit(ANTAPEX)).toBe(false);
    fireEvent.change(amountIn(productLine(GRANULE)), { target: { value: '2.3' } });
    const sent = await sentProducts(sheet);
    expect(Object.keys(sent).sort()).toEqual(['crosscheck', 'granule']);
    expect(sent.granule).toMatchObject({ totalAmount: 2.3, amountUnit: 'lb' });
  });

  test('palmetto bugs: a tested sprayer that puts out more mixes Crosscheck weaker', async () => {
    await openVisit('palmetto', { pestBand: { status: 'tested', galPer1000: 4, crosscheckPerGal: 0.25, lowered: true, note: 'Crosscheck is mixed weaker.' } });
    shows(CROSSCHECK, '0.25 fl oz per gallon');
  });

  test('palmetto bugs at a home with no size on file: nothing is asked', async () => {
    await openVisit('palmetto', { feet: null });
    expect(screen.queryByText('Linear feet missing')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Feet around the home' })).toBeNull();
  });

  test('a follow-up offers Antapex and the gel, both off, and no growth regulator', async () => {
    await openVisit('followup');
    expect([isOnVisit(ANTAPEX), isOnVisit(GEL)]).toEqual([false, false]);
    expect(screen.queryByRole('group', { name: /Gentrol|Tekko/ })).toBeNull();
    tapProduct(ANTAPEX);
    tapGallons(ANTAPEX, '½');
    shows(ANTAPEX, '½ gal · 5 g');
  });

  test('a vehicle: Tekko Pro shares the tank', async () => {
    await openVisit('vehicle');
    tapGallons(ANTAPEX, '½');
    shows(ANTAPEX, '½ gal · 5 g');
    shows('Tekko Pro IGR', '½ gal · 1 fl oz');
  });
});

describe('flea and bed bug visits, on the same lines', () => {
  test('a flea visit records the gallons tapped over the ones planned from the home', async () => {
    const sheet = await openVisit('flea', { homeSqft: 2000 });
    shows(ANTAPEX, '2 gal · 20 g');
    tapGallons(ANTAPEX, '1');
    const sent = await sentProducts(sheet);
    expect(Object.keys(sent).sort()).toEqual(['antapex', 'tekko']);
    expect(sent.antapex).toMatchObject({ totalAmount: 10, amountUnit: 'g', rate: 10, applicationMethod: 'spot_treatment' });
    expect(sent.tekko).toMatchObject({ totalAmount: 0.66, amountUnit: 'fl_oz', rate: 0.66 });
  });

  test('a bed bug visit records Crossfire alone, by the gallons tapped', async () => {
    const sheet = await openVisit('bedbug', { homeSqft: 2000 });
    tapGallons('MGK Crossfire Bed Bug Concentrate', '½');
    const sent = await sentProducts(sheet);
    expect(sent.crossfire).toMatchObject({ totalAmount: 6.5, amountUnit: 'fl_oz', rate: 13 });
    expect(Object.keys(sent)).toEqual(['crossfire']);
  });

  test('a flea visit is recorded at the strength picked on the mix sheet, its planned gallons kept', async () => {
    const sheet = await openVisit('flea', { homeSqft: 2000, mixed: { antapex: { label: 'High', amount: 30, unit: 'g', per: 'gallon' } } });
    shows(ANTAPEX, '30 g per gallon · Home 2,000 sq ft');
    shows(ANTAPEX, '2 gal · 60 g');
    const sent = await sentProducts(sheet);
    expect(sent.antapex).toMatchObject({ totalAmount: 60, amountUnit: 'g', rate: 30 });
    expect(sent.tekko).toMatchObject({ totalAmount: 1.32, amountUnit: 'fl_oz', rate: 0.66 });
  });

  test.each(['bedbug', 'bedbug2'])('a bed bug visit is recorded at the strength picked on the mix sheet (%s)', async (key) => {
    const sheet = await openVisit(key, { mixed: { crossfire: { label: 'Low', amount: 12, unit: 'fl_oz', per: 'gallon' } } });
    if (!isOnVisit('MGK Crossfire Bed Bug Concentrate')) tapProduct('MGK Crossfire Bed Bug Concentrate');
    tapGallons('MGK Crossfire Bed Bug Concentrate', '1');
    expect((await sentProducts(sheet)).crossfire).toMatchObject({ totalAmount: 12, amountUnit: 'fl_oz', rate: 12 });
  });

  test('a follow-up where nothing is found records no product', async () => {
    const sheet = await openVisit('bedbug2');
    expect(isOnVisit('MGK Crossfire Bed Bug Concentrate')).toBe(false);
    expect(await sentProducts(sheet)).toEqual({});
  });
});

describe('fire ant, and bee and wasp visits, on the same lines', () => {
  test('a fire ant visit records the pounds for the lawn', async () => {
    const sheet = await openVisit('fireant', { lawnSqft: 5750 });
    expect(screen.queryByRole('button', { name: /^Use 11.5 lb/ })).toBeNull();
    const sent = await sentProducts(sheet);
    expect(sent.topchoice).toMatchObject({ totalAmount: 11.5, amountUnit: 'lb', applicationMethod: 'granular_broadcast' });
  });

  test('a nest records only what was tapped, at its own strength', async () => {
    const sheet = await openVisit('wasp');
    expect([CROSSCHECK, SURFACTANT, ANTAPEX, 'Taurus SC'].map(isOnVisit)).toEqual([false, false, false, false]);
    tapProduct(ANTAPEX);
    tapGallons(ANTAPEX, '½');
    const sent = await sentProducts(sheet);
    expect(Object.keys(sent).sort()).toEqual(['antapex']);
    expect(sent.antapex).toMatchObject({ totalAmount: 15, amountUnit: 'g', rate: 30 });
  });

  test('Crosscheck at a nest brings its surfactant, both sized by one tap of gallons', async () => {
    const sheet = await openVisit('wasp');
    tapProduct(CROSSCHECK);
    expect(isOnVisit(SURFACTANT)).toBe(true);
    tapGallons(CROSSCHECK, '2');
    const sent = await sentProducts(sheet);
    expect(Object.keys(sent).sort()).toEqual(['crosscheck', 'surfactant']);
    expect(sent.crosscheck).toMatchObject({ totalAmount: 2, amountUnit: 'fl_oz', rate: 1 });
    expect(sent.surfactant.totalAmount).toBeCloseTo(0.125, 2);
  });

  test('a nest product whose strength the server withholds records its amount and no strength', async () => {
    const sheet = await openVisit('wasp', { cardRates: [{ id: 'antapex', cardStartRate: '' }] });
    tapProduct(ANTAPEX);
    fireEvent.change(amountIn(productLine(ANTAPEX)), { target: { value: '15' } });
    const sent = await sentProducts(sheet);
    expect(sent.antapex).toMatchObject({ totalAmount: 15, amountUnit: 'g' });
    expect(sent.antapex).not.toHaveProperty('rate');
  });

  test('an amount typed over the gallons keeps both, and the strength is what they come to', async () => {
    const sheet = await openVisit('wasp', { cardRates: [{ id: 'antapex', cardStartRate: 10 }] });
    tapProduct(ANTAPEX);
    tapGallons(ANTAPEX, '½');
    expect(within(productLine(ANTAPEX)).getByText(/10 g per gallon/)).toBeTruthy();
    fireEvent.change(amountIn(productLine(ANTAPEX)), { target: { value: '7' } });
    const sent = await sentProducts(sheet);
    expect(sent.antapex).toMatchObject({ totalAmount: 7, amountUnit: 'g', sprayedGallons: 0.5, rate: 14, rateUnit: 'g/gal' });
  });

  test('a nest product is recorded at the strength picked on the mix sheet', async () => {
    const sheet = await openVisit('wasp', { mixed: { antapex: { label: 'Medium', amount: 20, unit: 'g', per: 'gallon' } } });
    tapProduct(ANTAPEX);
    tapGallons(ANTAPEX, '½');
    expect((await sentProducts(sheet)).antapex).toMatchObject({ totalAmount: 10, amountUnit: 'g', rate: 20 });
  });
});
