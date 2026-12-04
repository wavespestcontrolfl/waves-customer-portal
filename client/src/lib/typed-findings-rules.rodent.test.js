import { describe, expect, test } from 'vitest';
import {
  isNoPesticideCloseoutAllowed,
  priorTrapCountFromStations,
  priorTrapCountFromStationState,
  rodentBaitMonitoringHold,
  rodentBaitNoPesticideExtra,
  rodentTrapCountOutWarning,
  trapSetupConflicts,
  typedFieldRequiredNow,
} from './typed-findings-rules';

describe('rodent closeout, trap count-out, and exclusion requiredUnless rules', () => {
  test('rodentTrapCountOutWarning warns on rodent_exclusion with and without priorTrapsSet', () => {
    expect(rodentTrapCountOutWarning('rodent_exclusion', {
      exclusion_work_completed: 'All traps removed (final check)',
    })).toMatch(/without recording Traps removed/i);

    const prior = priorTrapCountFromStations('trapping', Array.from({ length: 8 }, (_, i) => ({ id: i + 1 })));
    expect(prior).toBe(8);
    expect(priorTrapCountFromStationState({ program: 'trapping', entries: () => [1, 2, 3, 4, 5, 6, 7, 8] })).toBe(8);
    expect(rodentTrapCountOutWarning('rodent_exclusion', {
      exclusion_work_completed: 'All traps removed (final check)',
      traps_removed: 6,
    }, { priorTrapsSet: prior })).toMatch(/Removed 6 of 8 traps/);

    expect(rodentTrapCountOutWarning('rodent_exclusion', {
      exclusion_work_completed: 'All traps removed (final check)',
      traps_removed: 0,
    })).toMatch(/Traps removed is 0/i);

    expect(rodentTrapCountOutWarning('rodent_exclusion', {
      exclusion_work_completed: 'All traps removed (final check)',
      traps_removed: 8,
    })).toBeNull();
  });

  test('trapSetupConflicts rejects traps_removed of 0 paired with All traps removed chip on trapping and exclusion', () => {
    expect(trapSetupConflicts('rodent_trapping', {
      trap_visit_type: 'Follow-up check',
      trap_actions: 'All traps removed (final check)',
      traps_removed: 0,
    }).join(' ')).toMatch(/cannot be 0/i);

    expect(trapSetupConflicts('rodent_exclusion', {
      exclusion_work_completed: 'All traps removed (final check)',
      traps_removed: 0,
    }).join(' ')).toMatch(/cannot be 0/i);
  });

  test('typedFieldRequiredNow waives exclusion repair fields on trap-removal-only and inspection-only visits', () => {
    const field = {
      key: 'exclusion_materials',
      required: true,
      requiredUnless: {
        field: 'exclusion_work_completed',
        values: ['Inspection only', 'All traps removed (final check)'],
      },
    };
    expect(typedFieldRequiredNow(field, {})).toBe(true);
    expect(typedFieldRequiredNow(field, { exclusion_work_completed: 'All traps removed (final check)' })).toBe(false);
    expect(typedFieldRequiredNow(field, { exclusion_work_completed: 'Inspection only, All traps removed (final check)' })).toBe(false);
    expect(typedFieldRequiredNow(field, { exclusion_work_completed: 'Sealed entry point' })).toBe(true);
    expect(typedFieldRequiredNow(field, { exclusion_work_completed: 'Sealed entry point, All traps removed (final check)' })).toBe(true);
  });

  test('isNoPesticideCloseoutAllowed blocks waiver when rodent bait was refilled or replaced', () => {
    const baitService = { service_key_snapshot: 'rodent_bait_quarterly', service_type: 'Quarterly Rodent Bait Station Service' };
    expect(isNoPesticideCloseoutAllowed(baitService, { station_actions: 'Cleaned, Secured', bait_replaced: 'No' })).toBe(true);
    expect(isNoPesticideCloseoutAllowed(baitService, { station_actions: 'Cleaned, Refilled' })).toBe(false);
    expect(isNoPesticideCloseoutAllowed(baitService, { bait_replaced: 'Yes' })).toBe(false);
    expect(isNoPesticideCloseoutAllowed(
      baitService,
      {},
      { rodent_bait_station: { values: { station_actions: 'Refilled' } } },
    )).toBe(false);
    expect(isNoPesticideCloseoutAllowed({ service_type: 'Rodent Bait Station Check' }, {})).toBe(true);
    expect(isNoPesticideCloseoutAllowed({ service_key_snapshot: 'dethatching' }, {})).toBe(false);
    expect(rodentBaitNoPesticideExtra({ type: 'rodent_bait_station', values: { station_actions: 'Cleaned' } }, []))
      .toEqual({ noPesticideApplied: true });
    expect(rodentBaitNoPesticideExtra({ type: 'rodent_bait_station', values: { station_actions: 'Refilled' } }, []))
      .toEqual({});
    expect(rodentBaitMonitoringHold({ type: 'rodent_bait_station' }, { station_actions: 'Refilled' }, []))
      .toMatch(/Log the rodent bait product/);
    expect(rodentBaitMonitoringHold({ type: 'rodent_bait_station' }, { station_actions: 'Cleaned' }, [])).toBe('');
  });
});
