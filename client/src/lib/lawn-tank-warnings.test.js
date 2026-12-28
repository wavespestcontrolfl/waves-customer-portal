import { describe, expect, it } from 'vitest';
import { surfactantSpotPlan, tankWarningsForRow } from './lawn-tank-warnings';

describe('lawn-tank-warnings', () => {
  it('says Vendra II is for beds only, with Recognition in the tank too', () => {
    const rows = [{ name: 'Vendra II Herbicide' }, { name: 'Recognition Post Emergent Herbicide' }];
    expect(tankWarningsForRow(rows[0], rows)).toEqual([expect.stringMatching(/landscape beds only/)]);
    expect(tankWarningsForRow({ name: 'Fusilade II Post Emergent Liquid Herbicide' }, rows)).toEqual([]);
  });

  it('warns on non-selective herbicides, Fusilade II without Recognition, and SedgeHammer+ with extra surfactant', () => {
    expect(tankWarningsForRow({ name: 'Ranger Pro Herbicide' }, [])).toEqual([
      expect.stringMatching(/dedicated non-selective sprayer only/i),
    ]);
    expect(tankWarningsForRow({ name: 'Fusilade II Post Emergent Liquid Herbicide' }, [
      { name: 'Fusilade II Post Emergent Liquid Herbicide' },
    ])).toEqual([expect.stringMatching(/without Recognition/i)]);
    expect(tankWarningsForRow({ name: 'Fusilade II Post Emergent Liquid Herbicide' }, [
      { name: 'Recognition Post Emergent Herbicide' },
      { name: 'Fusilade II Post Emergent Liquid Herbicide' },
    ])).toEqual([]);

    const sedge = { name: 'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide' };
    const nis = { name: 'LESCO 90/10 Nonionic Surfactant', product: { category: 'adjuvant' } };
    expect(tankWarningsForRow(sedge, [sedge, nis])).toEqual([
      expect.stringMatching(/already contains surfactant/i),
    ]);
    expect(tankWarningsForRow(sedge, [sedge])).toEqual([]);
  });

  const nis = { name: 'LESCO 90/10 Nonionic Surfactant', product: { category: 'adjuvant' } };

  it.each([
    ['Blindside Herbicide', 'Blindside'], ['Dismiss 64 oz', 'Dismiss'], ['Dismiss NXT', 'Dismiss'],
    ['Sulfentrazone 4SC Select', 'Dismiss'], ['SpeedZone Southern', 'SpeedZone'], ['Fludioxonil SC Fungicide', 'Fludioxonil SC'],
  ])('says to leave surfactant out of %s', (name, short) => {
    const row = { name };
    expect(tankWarningsForRow(row, [row])).toEqual([]);
    expect(tankWarningsForRow(row, [row, nis])).toEqual([`Surfactant not recommended with ${short}. Leave it out.`]);
  });

  it.each([
    ['Certainty Turf Herbicide', 'Certainty'], ['Atticus Sertay', 'Certainty'], ['Halo 75WDG Select', 'SedgeHammer'], ['Empero Herbicide', 'SedgeHammer'],
    ['Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', 'SedgeHammer'],
    ['Recognition Post Emergent Herbicide', 'Recognition'],
  ])('says %s needs surfactant only while it is missing', (name, short) => {
    const row = { name };
    expect(tankWarningsForRow(row, [row])).toEqual([`${short} needs surfactant: 2 tsp per gallon.`]);
    expect(tankWarningsForRow(row, [row, nis])).toEqual([]);
  });

  it('asks for no surfactant beside Celsius, where the heat rule decides', () => {
    const rows = [{ name: 'Celsius WG', weedGroup: 'w' }, { name: 'Certainty Turf Herbicide', weedGroup: 'w' }];
    expect(rows.flatMap((row) => tankWarningsForRow(row, rows))).toEqual([]);
  });

  it('does not read the weed mix surfactant into the tank beside it', () => {
    const mixNis = { ...nis, weedGroup: 'w' };
    const dismiss = { name: 'Dismiss 64 oz' };
    expect(tankWarningsForRow(dismiss, [dismiss, { name: 'Celsius WG', weedGroup: 'w' }, mixNis])).toEqual([]);
    const inMix = { name: 'Dismiss 64 oz', weedGroup: 'w' };
    expect(tankWarningsForRow(inMix, [inMix, mixNis])).toHaveLength(1);
  });

  it('does not read a product beside the weed mix into it', () => {
    const certainty = { name: 'Certainty Turf Herbicide', weedGroup: 'w' };
    const missing = ['Certainty needs surfactant: 2 tsp per gallon.'];
    expect(tankWarningsForRow(certainty, [certainty, { name: 'Blindside Herbicide' }])).toEqual(missing);
    expect(tankWarningsForRow(certainty, [certainty, nis])).toEqual(missing);
    expect(tankWarningsForRow(certainty, [certainty, { ...nis, weedGroup: 'w' }])).toEqual([]);
  });

  it('judges no product its list does not name', () => {
    for (const name of ['Taurus SC', 'LESCO Crosscheck Plus', 'Celsius WG', 'Acelepryn Insecticide', 'Medallion SC']) {
      expect(tankWarningsForRow({ name }, [{ name }, nis])).toEqual([]);
    }
  });

  it('derives 0.32 fl_oz/gal surfactant spot plan from protocol concentrationPct or manual catalog default', () => {
    expect(surfactantSpotPlan({
      name: 'LESCO 90/10 Nonionic Surfactant',
      spotExempt: true,
      plannedConcentrationPct: 0.25,
      plannedCarrierGalPer1000: 2,
    })).toEqual({ flOzPerGal: 0.32, carrier: 2, label: '0.25% v/v' });

    // Legacy spotExempt row with no plannedConcentrationPct returns null
    expect(surfactantSpotPlan({ name: 'Tank Surfactant', spotExempt: true })).toBeNull();

    // Manually added Surf-AC 910 with catalog 0.32 fl_oz/gal computes automatically
    expect(surfactantSpotPlan({
      name: 'Surf-AC 910 Nonionic Surfactant',
      spotExempt: false,
      product: { category: 'adjuvant', default_rate: '0.32', default_unit: 'fl_oz/gal' },
    })).toEqual({ flOzPerGal: 0.32, carrier: 2, label: '0.32 fl oz/gal' });
  });
});
