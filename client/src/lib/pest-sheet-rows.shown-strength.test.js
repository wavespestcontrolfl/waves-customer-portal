import { describe, expect, test } from 'vitest';
import { shownStrength } from './pest-sheet-rows';

const antapex = { name: 'Atticus Antapex WSG', dimension: 'weight', amountUnit: 'g', totalAmount: '15', mixRate: '10', rateInput: '', amountTyped: true,
  product: { name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal' } };
const taurus = { name: 'Taurus SC', dimension: 'liquid', amountUnit: 'fl_oz', totalAmount: '1.2', mixRate: '0.4', rateInput: '', amountTyped: true, tapGallons: true,
  product: { name: 'Taurus SC', default_rate: '0.4-0.8', default_unit: 'fl_oz/gal' } };

// Dec 30 2026: 163 product lines were saved with no strength, though the line said "10 g per gallon".
describe('the strength an entered amount goes on the record with', () => {
  test('the one the line shows, typed or said aloud', () => {
    expect(shownStrength(antapex, 'spot_treatment')).toEqual({ rate: '10', rateUnit: 'g/gal' });
    expect(shownStrength({ ...antapex, amountTyped: false, rateInput: null, saidOnLine: true, amountFilled: '15 g' }, 'spot_treatment')).toEqual({ rate: '10', rateUnit: 'g/gal' });
    expect(shownStrength(taurus, 'perimeter_spray')).toEqual({ rate: '0.4', rateUnit: 'fl_oz/gal' });
  });
  test('none where the line shows none, the rate was entered, or the sheet worked the amount out', () => {
    expect(shownStrength({ ...antapex, product: { name: 'Gel' }, mixRate: undefined }, 'spot_treatment')).toBeNull();
    expect(shownStrength(antapex, 'bait_placement')).toBeNull();
    expect(shownStrength({ ...antapex, rateInput: '20' }, 'spot_treatment')).toBeNull();
    expect(shownStrength({ ...antapex, amountTyped: false, rateInput: null }, 'spot_treatment')).toBeNull();
    expect(shownStrength({ ...antapex, totalAmount: '' }, 'spot_treatment')).toBeNull();
  });
  test('Taurus above its house tank stays without one, so the yearly count still reads the stronger mix', () => {
    expect(shownStrength({ ...taurus, totalAmount: '2.8' }, 'perimeter_spray')).toEqual({ rate: '', rateUnit: '' });
    expect(shownStrength({ ...taurus, totalAmount: '1', amountUnit: 'gal' }, 'perimeter_spray')).toEqual({ rate: '', rateUnit: '' });
    // Known by its EPA number under another name.
    const renamed = { ...taurus, name: 'Fipronil 9.1', mixRate: '0.4', product: { ...taurus.product, name: 'Fipronil 9.1', epa_reg_number: '53883-279' } };
    expect(shownStrength(renamed, 'perimeter_spray')).toMatchObject({ rate: '0.4' });
    expect(shownStrength({ ...renamed, totalAmount: '2.8' }, 'perimeter_spray')).toEqual({ rate: '', rateUnit: '' });
  });
  test('the surfactant is not a treatment and shows no strength of its own', () => {
    expect(shownStrength({ ...taurus, name: 'LESCO 90/10 Nonionic Surfactant' }, 'spot_treatment')).toBeNull();
  });
});
