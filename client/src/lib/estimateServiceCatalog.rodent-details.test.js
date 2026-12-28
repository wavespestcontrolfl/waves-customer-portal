import { describe, expect, it } from 'vitest';
import { rodentDetailsBlock } from './estimateServiceCatalog';

describe('rodent quotes need their size before a price', () => {
  it('asks sanitation for the area, then the debris, and takes 0 as none', () => {
    const form = { svcRodentSanitation: true, sanitationArea: '', sanitationDebris: '' };
    expect(rodentDetailsBlock(form)).toBe('Rodent sanitation: How many sq ft to clean?');
    expect(rodentDetailsBlock({ ...form, sanitationArea: '0' })).toMatch(/sq ft to clean/);
    expect(rodentDetailsBlock({ ...form, sanitationArea: '400' })).toMatch(/cubic feet of debris/);
    expect(rodentDetailsBlock({ ...form, sanitationArea: '400', sanitationDebris: '0' })).toBe('');
  });

  it('asks exclusion for the openings, and takes any spot, footage or the whole home', () => {
    const form = { svcExclusion: true, exclSealScope: 'spot', exclStandardWireMesh: '', exclWaive: 'NO' };
    expect(rodentDetailsBlock(form)).toMatch(/openings to seal/);
    for (const scope of [{ exclStandardWireMesh: '3' }, { exclCustomBirdBox: '1' }, { exclMeshSoftLF: '20' }, { exclRoofStyle: 'barrel_tile', exclBarrelEaveFt: '60' }, { exclSealScope: 'whole_home' }]) {
      expect(rodentDetailsBlock({ ...form, ...scope })).toBe('');
    }
  });

  it.each(['', 'shingle', 'flat_tile'])('does not count eave footage left behind when the roof is now "%s"', (exclRoofStyle) => {
    expect(rodentDetailsBlock({ svcExclusion: true, exclSealScope: 'spot', exclRoofStyle, exclBarrelEaveFt: '60' })).toMatch(/openings to seal/);
  });

  it('leaves every other quote alone', () => {
    expect(rodentDetailsBlock({ svcPest: true, svcRodentTrap: true })).toBe('');
  });
});
