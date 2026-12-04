import { describe, expect, test } from 'vitest';
import { isSafePhotoPreset, resolveServicePhotoPrompt } from './service-photo-presets';

describe('service-photo-presets', () => {
  test('leaves clean routine pest maintenance stops completely untouched (zero nudge, zero presets)', () => {
    expect(resolveServicePhotoPrompt({
      serviceType: 'Quarterly Pest Control',
      serviceKey: 'pest_general_quarterly',
      activityFound: false,
    })).toEqual({ showNudge: false, nudgeText: null, presets: [] });

    expect(resolveServicePhotoPrompt({
      serviceType: 'Quarterly Pest Control',
      serviceKey: 'pest_general_quarterly',
      activityFound: null,
    })).toEqual({ showNudge: false, nudgeText: null, presets: [] });
  });

  test('triggers contextual photo nudge and dynamic pest+zone presets when activity is found', () => {
    const res = resolveServicePhotoPrompt({
      serviceType: 'Quarterly Pest Control',
      serviceKey: 'pest_general_quarterly',
      activityFound: true,
      foundPests: ['Ants'],
      foundZones: ['Lanai / patio'],
    });
    expect(res.showNudge).toBe(true);
    expect(res.nudgeText).toMatch(/Optional:/i);
    expect(res.presets[0]).toBe('Ants activity — Lanai / patio');
    expect(res.presets.every(isSafePhotoPreset)).toBe(true);
  });

  test('keeps rodent presets strictly service-truthful (never claims sealed/exclusion on trapping or bait-station stops)', () => {
    const trapping = resolveServicePhotoPrompt({
      serviceType: 'Rodent Trapping Follow-Up',
      typedType: 'rodent_trapping',
    });
    expect(trapping.showNudge).toBe(true);
    expect(trapping.presets).toContain('Trap checked and reset');
    expect(trapping.presets.join(' ')).not.toMatch(/sealed|proofing/i);

    const bait = resolveServicePhotoPrompt({
      serviceType: 'Rodent Bait Station Service',
      typedType: 'rodent_bait_station',
    });
    expect(bait.showNudge).toBe(true);
    expect(bait.presets).toContain('Bait station checked');
    expect(bait.presets.join(' ')).not.toMatch(/sealed|proofing/i);

    const exclusion = resolveServicePhotoPrompt({
      serviceType: 'Rodent Exclusion Service',
      typedType: 'rodent_exclusion',
    });
    expect(exclusion.showNudge).toBe(true);
    expect(exclusion.presets).toContain('Entry point sealed');
  });

  test('covers Bee/Wasp, Initial, Re-Service, Termite, and Specialty while excluding Lawn, Tree & Shrub, WDO, and Pre-Slab', () => {
    expect(resolveServicePhotoPrompt({ serviceType: 'Wasp Nest Removal' }).presets).toContain('Nest removed');
    expect(resolveServicePhotoPrompt({ serviceType: 'Initial Pest Control', visitReason: 'initial' }).presets).toContain('Exterior perimeter treated');
    expect(resolveServicePhotoPrompt({ serviceType: 'Pest Re-Service', isCallback: true }).presets).toContain('Follow-up area treated');
    expect(resolveServicePhotoPrompt({ serviceType: 'Sentricon Termite Monitoring' }).presets).toContain('Monitoring station checked');
    expect(resolveServicePhotoPrompt({ serviceType: 'German Cockroach Treatment' }).presets).toContain('Activity area treated');

    for (const excluded of ['WDO Inspection', 'Termite Pre-Slab Treatment', 'Lawn Care Service', 'Tree & Shrub Care']) {
      expect(resolveServicePhotoPrompt({ serviceType: excluded, activityFound: true })).toEqual({
        showNudge: false,
        nudgeText: null,
        presets: [],
      });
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
