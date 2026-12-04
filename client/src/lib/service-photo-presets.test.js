import { describe, expect, test } from 'vitest';
import { isSafePhotoPreset, resolveServicePhotoPrompt, resolveVisitPhotoPrompt } from './service-photo-presets';
import { applyActivityChoice, applyFindingChip } from '../components/tech/FastCompleteSpeedParts';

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

  test('triggers contextual photo nudge and dynamic pest+zone presets when activity is found (boolean or FastActivitySection yes/no string)', () => {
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

    // Real FastCompleteSheet form state uses 'yes' / 'no' strings from applyActivityChoice.
    const svc = { serviceType: 'Quarterly Pest Control', routedServiceKey: 'pest_general_quarterly' };
    const ctx = { visit: { serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly' } };
    let form = applyActivityChoice({ note: '', foundPests: [], foundZones: [] }, 'no');
    expect(resolveVisitPhotoPrompt(svc, ctx, form)).toEqual({ showNudge: false, nudgeText: null, presets: [] });

    form = applyActivityChoice(form, 'yes');
    form = applyFindingChip(form, 'foundPests', 'Ants');
    form = applyFindingChip(form, 'foundZones', 'Lanai / patio');
    const fromForm = resolveVisitPhotoPrompt(svc, ctx, form);
    expect(fromForm.showNudge).toBe(true);
    expect(fromForm.presets[0]).toBe('Ants activity — Lanai / patio');
  });

  test('keeps rodent presets strictly service-truthful across exclusion, trapping, bait stations, sanitation, and inspection', () => {
    const trapping = resolveServicePhotoPrompt({
      serviceType: 'Rodent Trapping Follow-Up',
      typedType: 'rodent_trapping',
    });
    expect(trapping.showNudge).toBe(true);
    expect(trapping.presets).toContain('Trap checked and reset');
    expect(trapping.presets.join(' ')).not.toMatch(/sealed|proofing|station/i);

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

    const inspection = resolveServicePhotoPrompt({
      serviceType: 'Rodent Inspection',
      typedType: 'rodent_inspection',
    });
    expect(inspection.showNudge).toBe(true);
    expect(inspection.presets).toContain('Entry gap noted during inspection');
    expect(inspection.presets.join(' ')).not.toMatch(/station|trap|sealed|proofing/i);

    const sanitation = resolveServicePhotoPrompt({
      serviceType: 'Rodent Sanitation',
      typedType: 'rodent_sanitation',
    });
    expect(sanitation.showNudge).toBe(true);
    expect(sanitation.presets).toContain('Sanitation area treated');
    expect(sanitation.presets.join(' ')).not.toMatch(/station|trap|sealed|proofing/i);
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
