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
