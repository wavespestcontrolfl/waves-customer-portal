// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import {
  buildCloseoutGapPrompts,
  hasLeftoverOfficeMarker,
  hashCloseoutNote,
  parseDeterministicGapAnswer,
} from './closeout-gap-prompts';

describe('closeout-gap-prompts (Phase 2 deterministic gap prompts & slot answers)', () => {
  test('asks for product when visit requires one and none are active', () => {
    const prompts = buildCloseoutGapPrompts({ activeRows: [], needsProduct: true });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toEqual(expect.objectContaining({ slot: 'product', prompt: 'Which product did you use?' }));
  });

  test('an answer about bait counts blocks, never the stations they went into', () => {
    const [ask] = buildCloseoutGapPrompts({ activeRows: [{ productId: 'p1', name: 'Tomcat', measure: 'block', units: ['each'], totalAmount: '' }], hasAmountFn: (row) => Boolean(row.totalAmount) });
    expect(ask.prompt).toBe('How many blocks of Tomcat in all?');
    const answer = (dimension, said) => parseDeterministicGapAnswer({ slot: 'amount', productId: 'p1', dimension, units: ['each'] }, said);
    expect(answer('block', 'eight blocks')).toMatchObject({ matched: true, patch: { totalAmount: '8', amountUnit: 'each' } });
    for (const said of ['four stations', 'four stations, two blocks']) expect(answer('block', said)).toEqual({ matched: false });
    for (const rate of ['each', 'apiece', 'a box', 'to a box', 'times four']) expect(answer('block', `two blocks ${rate}`)).toEqual({ matched: false });
    expect(answer('count', 'four stations')).toMatchObject({ matched: true, patch: { totalAmount: '4', amountUnit: 'each' } });
    expect(answer('count', 'eight blocks')).toEqual({ matched: false });
  });

  test('asks for missing amount and parses spoken numbers + units deterministically at $0', () => {
    const prompts = buildCloseoutGapPrompts({
      activeRows: [{ productId: 'p1', name: 'Taurus SC', measure: 'liquid', units: ['fl_oz', 'gal'], totalAmount: '' }],
      needsProduct: true,
      hasAmountFn: (r) => Number(r.totalAmount) > 0,
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0].prompt).toBe('How much Taurus SC did you apply?');

    expect(parseDeterministicGapAnswer(prompts[0], '2/3 gallon')).toEqual(expect.objectContaining({
      matched: true,
      patch: { totalAmount: '0.67', amountUnit: 'gal' },
    }));
    expect(parseDeterministicGapAnswer(prompts[0], 'four ounces')).toEqual(expect.objectContaining({
      matched: true,
      patch: { totalAmount: '4', amountUnit: 'fl_oz' },
    }));
    expect(parseDeterministicGapAnswer(prompts[0], '.25 oz')).toEqual(expect.objectContaining({
      matched: true,
      patch: { totalAmount: '0.25', amountUnit: 'fl_oz' },
    }));
    expect(parseDeterministicGapAnswer(prompts[0], 'twenty five gallons')).toEqual(expect.objectContaining({
      matched: true,
      patch: { totalAmount: '25', amountUnit: 'gal' },
    }));
    // Rejects mismatched measure unit (pounds for liquid), negated, compound decimal/hundreds, rates, or self-corrections
    expect(parseDeterministicGapAnswer(prompts[0], '5 pounds')).toEqual({ matched: false });
    expect(parseDeterministicGapAnswer(prompts[0], 'not 2 gallons')).toEqual({ matched: false });
    expect(parseDeterministicGapAnswer(prompts[0], '1 gallon actually 2 gallons')).toEqual({ matched: false });
    expect(parseDeterministicGapAnswer(prompts[0], 'one point five gallons')).toEqual({ matched: false });
    expect(parseDeterministicGapAnswer(prompts[0], '3 ounces per gallon')).toEqual({ matched: false });
  });

  test('derives allowed units and oz-vs-fl_oz mapping from actual Fast Complete row.dimension', () => {
    const dryPrompts = buildCloseoutGapPrompts({
      activeRows: [{ productId: 'p-dry', name: 'Advion Ant Granules', dimension: 'weight', totalAmount: '' }],
      needsProduct: true,
      hasAmountFn: (r) => Number(r.totalAmount) > 0,
    });
    expect(dryPrompts[0]).toEqual(expect.objectContaining({ dimension: 'weight', units: ['g', 'oz', 'lb'] }));
    expect(parseDeterministicGapAnswer(dryPrompts[0], '4 ounces')).toEqual(expect.objectContaining({
      matched: true,
      patch: { totalAmount: '4', amountUnit: 'oz' },
    }));
    expect(parseDeterministicGapAnswer(dryPrompts[0], '2 gallons')).toEqual({ matched: false });
  });

  test('parses application method answers and validates against allowedMethods', () => {
    const prompt = { slot: 'method', productId: 'p2', productName: 'Bifen I/T', allowedMethods: ['perimeter_spray', 'spot_treatment'] };
    expect(parseDeterministicGapAnswer(prompt, 'perimeter spray around foundation')).toEqual(expect.objectContaining({
      matched: true,
      patch: { method: 'perimeter_spray' },
    }));
    expect(parseDeterministicGapAnswer(prompt, 'granular broadcast')).toEqual({ matched: false });
  });

  test('detects leftover explicit office markers without false-positiving commercial or prose phrases', () => {
    expect(hasLeftoverOfficeMarker('Treated eaves. Office note: call before arriving')).toBe(true);
    expect(hasLeftoverOfficeMarker('Sprayed for the office kitchen.')).toBe(false);
    expect(hasLeftoverOfficeMarker('Checked the office note from last visit and sprayed patio.')).toBe(false);
    expect(hashCloseoutNote('Treated  lanai.')).toBe(hashCloseoutNote('treated lanai.'));
  });
});
