const { decideVoiceRoute, isAfterHoursOrWeekendET, resolveStagedDaytimeOverflowSec } = require('../services/voice-route-decision');

const ET_WED_NOON = new Date('2026-06-24T16:00:00Z'); // Wed 12:00 ET
const ET_WED_0759 = new Date('2026-06-24T11:59:00Z'); // Wed 07:59 ET
const ET_WED_1800 = new Date('2026-06-24T22:00:00Z'); // Wed 18:00 ET
const ET_SUN_NOON = new Date('2026-06-28T16:00:00Z'); // Sun 12:00 ET
const CFG = { agentEndpoint: 'wss://example.test/relay', noAnswerBackstopEnabled: true, v2StagedPickup: true };

describe('realtime-v2 staged pickup routing (behind gateEnabled && v2Enabled && explicit opt-in)', () => {
  test('master gate OFF, v2Enabled OFF, or unset v2StagedPickup opt-in leaves existing behavior unchanged', () => {
    expect(decideVoiceRoute({ phase: 'initial', gateEnabled: false, v2Enabled: true, config: CFG, now: ET_WED_1800 }))
      .toEqual({ action: 'normal', reason: 'gate_off' });
    expect(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: false, config: CFG, now: ET_WED_1800 }))
      .toEqual({ action: 'normal', reason: 'ring_staff_first' });
    expect(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: { agentEndpoint: 'wss://example.test/relay' }, now: ET_WED_1800 }))
      .toEqual({ action: 'normal', reason: 'ring_staff_first' });
  });

  test('v2Enabled ON routes after-hours (6 PM-8 AM ET) and weekends straight to V2 agent when endpoint set', () => {
    expect(isAfterHoursOrWeekendET(ET_WED_NOON)).toBe(false);
    expect(isAfterHoursOrWeekendET(ET_WED_0759)).toBe(true);
    expect(isAfterHoursOrWeekendET(ET_WED_1800)).toBe(true);
    expect(isAfterHoursOrWeekendET(ET_SUN_NOON)).toBe(true);

    expect(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: CFG, now: ET_WED_0759 }))
      .toEqual({ action: 'agent', reason: 'v2_after_hours_instant_pickup' });
    expect(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: CFG, now: ET_WED_1800 }))
      .toEqual({ action: 'agent', reason: 'v2_after_hours_instant_pickup' });
    expect(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: CFG, now: ET_SUN_NOON }))
      .toEqual({ action: 'agent', reason: 'v2_after_hours_instant_pickup' });
    expect(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: { ...CFG, v2StagedPickup: false }, now: ET_SUN_NOON }))
      .toEqual({ action: 'normal', reason: 'ring_staff_first' });
    expect(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: { agentEndpoint: '+19415550100' }, now: ET_SUN_NOON }))
      .toEqual({ action: 'normal', reason: 'ring_staff_first' });
  });

  test('v2Enabled ON uses bounded daytime overflow seconds (default 18s, clamped 12-30s)', () => {
    expect(resolveStagedDaytimeOverflowSec({})).toBe(18);
    expect(resolveStagedDaytimeOverflowSec({ daytimeOverflowSec: 5 })).toBe(12);
    expect(resolveStagedDaytimeOverflowSec({ daytimeOverflowSec: 45 })).toBe(30);
    expect(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: { ...CFG, daytimeOverflowSec: 15 }, now: ET_WED_NOON }))
      .toEqual({ action: 'normal', reason: 'ring_staff_first', ringTimeoutSec: 15 });
  });
});
