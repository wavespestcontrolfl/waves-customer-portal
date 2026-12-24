import { describe, expect, test } from 'vitest';
import { isSafePhotoPreset, resolveServicePhotoPresets, resolveVisitPhotoPresets } from './service-photo-presets';

describe('service-photo-presets', () => {
  test('leaves clean routine pest maintenance stops completely untouched (zero presets)', () => {
    expect(resolveServicePhotoPresets({
      serviceType: 'Quarterly Pest Control',
      serviceKey: 'pest_general_quarterly',
      activityFound: false,
    })).toEqual([]);

    expect(resolveServicePhotoPresets({
      serviceType: 'Quarterly Pest Control',
      serviceKey: 'pest_general_quarterly',
      activityFound: null,
    })).toEqual([]);
  });

  test('triggers dynamic pest+zone presets when activity is found (boolean or FastActivitySection yes/no string)', () => {
    const res = resolveServicePhotoPresets({
      serviceType: 'Quarterly Pest Control',
      serviceKey: 'pest_general_quarterly',
      activityFound: true,
      foundPests: ['Ants'],
      foundZones: ['Lanai / patio'],
    });
    expect(res[0]).toBe('Ants activity — Lanai / patio');
    expect(res.every(isSafePhotoPreset)).toBe(true);

    // Visit photo prompt accepts boolean or legacy 'yes' / 'no' strings on form state.
    const svc = { serviceType: 'Quarterly Pest Control', routedServiceKey: 'pest_general_quarterly' };
    const ctx = { visit: { serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly' } };
    expect(resolveVisitPhotoPresets(svc, ctx, { note: '', activityFound: 'no', foundPests: [], foundZones: [] }))
      .toEqual([]);

    const fromForm = resolveVisitPhotoPresets(svc, ctx, {
      note: '',
      activityFound: 'yes',
      foundPests: ['Ants'],
      foundZones: ['Lanai / patio'],
    });
    expect(fromForm[0]).toBe('Ants activity — Lanai / patio');
  });

  test('keeps rodent presets strictly service-truthful across exclusion, trapping, bait stations, sanitation, and inspection', () => {
    const trapping = resolveServicePhotoPresets({
      serviceType: 'Rodent Trapping Follow-Up',
      typedType: 'rodent_trapping',
    });
    expect(trapping).toContain('Trap checked and reset');
    expect(trapping.join(' ')).not.toMatch(/sealed|proofing|station/i);

    const bait = resolveServicePhotoPresets({
      serviceType: 'Rodent Bait Station Service',
      typedType: 'rodent_bait_station',
    });
    expect(bait).toContain('Bait station checked');
    expect(bait.join(' ')).not.toMatch(/sealed|proofing/i);

    const exclusion = resolveServicePhotoPresets({
      serviceType: 'Rodent Exclusion Service',
      typedType: 'rodent_exclusion',
    });
    expect(exclusion).toContain('Entry point sealed');

    const inspection = resolveServicePhotoPresets({
      serviceType: 'Rodent Inspection',
      typedType: 'rodent_inspection',
    });
    expect(inspection).toContain('Entry gap noted during inspection');
    expect(inspection.join(' ')).not.toMatch(/station|trap|sealed|proofing/i);

    const sanitation = resolveServicePhotoPresets({
      serviceType: 'Rodent Sanitation',
      typedType: 'rodent_sanitation',
    });
    expect(sanitation).toContain('Sanitation area treated');
    expect(sanitation.join(' ')).not.toMatch(/station|trap|sealed|proofing/i);
  });

  test('covers Bee/Wasp, Initial, Re-Service, Termite, and Specialty while excluding Lawn, Tree & Shrub, WDO, and Pre-Slab', () => {
    expect(resolveServicePhotoPresets({ serviceType: 'Wasp Nest Removal' })).toContain('Nest removed');
    expect(resolveServicePhotoPresets({ serviceType: 'Initial Pest Control', visitReason: 'initial' })).toContain('Exterior perimeter treated');
    expect(resolveServicePhotoPresets({ serviceType: 'Pest Re-Service', isCallback: true })).toContain('Follow-up area treated');
    expect(resolveServicePhotoPresets({ serviceType: 'Sentricon Termite Monitoring' })).toContain('Monitoring station checked');
    expect(resolveServicePhotoPresets({ serviceType: 'German Cockroach Treatment' })).toContain('Activity area treated');

    for (const excluded of ['WDO Inspection', 'Termite Pre-Slab Treatment', 'Lawn Care Service', 'Tree & Shrub Care']) {
      expect(resolveServicePhotoPresets({ serviceType: excluded, activityFound: true })).toEqual([]);
    }
  });

  test('safety guard rejects banned words, guarantees, access codes, and prices', () => {
    expect(isSafePhotoPreset('Pet-safe spray around patio')).toBe(false);
    expect(isSafePhotoPreset('Ants completely eliminated')).toBe(false);
    expect(isSafePhotoPreset('Gate code 4471 back door')).toBe(false);
    expect(isSafePhotoPreset('Treatment $150 completed')).toBe(false);
    expect(isSafePhotoPreset('Ants activity — Lanai / patio')).toBe(true);
  });
});
