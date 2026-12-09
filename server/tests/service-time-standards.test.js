const {
  SERVICE_TIME_STANDARDS,
  PLANNING_MINUTES,
  isSecondStopFollowUp,
  isBigJobDefaultDuration,
} = require('../services/scheduling/service-time-standards');

describe('canonical service time standards', () => {
  test('maintains single source of truth for plan vs pure work minutes', () => {
    expect(SERVICE_TIME_STANDARDS.quarterlyPest).toEqual({ planMinutes: 25, workMinutes: 25 });
    expect(SERVICE_TIME_STANDARDS.biMonthlyPest).toEqual({ planMinutes: 25, workMinutes: 25 });
    expect(SERVICE_TIME_STANDARDS.monthlyPest).toEqual({ planMinutes: 20, workMinutes: 20 });
    expect(SERVICE_TIME_STANDARDS.recurringLawn).toEqual({ planMinutes: 20, workMinutes: 20 });
    expect(SERVICE_TIME_STANDARDS.lawnRound).toEqual({ planMinutes: 20, workMinutes: 20 });
    expect(SERVICE_TIME_STANDARDS.monthlyLawn).toEqual({ planMinutes: 20, workMinutes: 20 });
    expect(SERVICE_TIME_STANDARDS.oneTimePest).toEqual({ planMinutes: 40, workMinutes: 30 });
    expect(SERVICE_TIME_STANDARDS.semiannualPest).toEqual({ planMinutes: 40, workMinutes: 30 });
    expect(SERVICE_TIME_STANDARDS.pestReService).toEqual({ planMinutes: 15, workMinutes: 15 });
    expect(SERVICE_TIME_STANDARDS.treeShrub).toEqual({ planMinutes: 25, workMinutes: 25 });
    expect(SERVICE_TIME_STANDARDS.mosquito).toEqual({ planMinutes: 30, workMinutes: 30 });
    expect(SERVICE_TIME_STANDARDS.wdoInspection).toEqual({ planMinutes: 60, workMinutes: 55 });
    expect(SERVICE_TIME_STANDARDS.fleaTick).toEqual({ planMinutes: 45, workMinutes: 45 });
    expect(SERVICE_TIME_STANDARDS.fleaTickFollowUp).toEqual({ planMinutes: 30, workMinutes: 30 });
    expect(SERVICE_TIME_STANDARDS.cockroach).toEqual({ planMinutes: 45, workMinutes: 45 });
    expect(SERVICE_TIME_STANDARDS.cockroachFollowUp).toEqual({ planMinutes: 30, workMinutes: 30 });
    expect(SERVICE_TIME_STANDARDS.germanRoach).toEqual({ planMinutes: 45, workMinutes: 45 });
    expect(SERVICE_TIME_STANDARDS.germanRoachFollowUp).toEqual({ planMinutes: 30, workMinutes: 30 });
    expect(SERVICE_TIME_STANDARDS.vehicleRoach).toEqual({ planMinutes: 30, workMinutes: 30 });
    expect(SERVICE_TIME_STANDARDS.vehicleRoachFollowUp).toEqual({ planMinutes: 20, workMinutes: 20 });
    expect(SERVICE_TIME_STANDARDS.honeyBee).toEqual({ planMinutes: 45, workMinutes: 45 });
    expect(SERVICE_TIME_STANDARDS.stingingInsect).toEqual({ planMinutes: 30, workMinutes: 30 });
  });

  test('PLANNING_MINUTES derives directly from SERVICE_TIME_STANDARDS', () => {
    expect(PLANNING_MINUTES.recurringPest).toBe(SERVICE_TIME_STANDARDS.quarterlyPest.planMinutes);
    expect(PLANNING_MINUTES.wdoInspection).toBe(SERVICE_TIME_STANDARDS.wdoInspection.planMinutes);
    expect(PLANNING_MINUTES.treeShrub).toBe(SERVICE_TIME_STANDARDS.treeShrub.planMinutes);
    expect(PLANNING_MINUTES.fleaTickFollowUp).toBe(SERVICE_TIME_STANDARDS.fleaTickFollowUp.planMinutes);
  });

  test('isSecondStopFollowUp detects follow-up / 2nd stop visits safely', () => {
    expect(isSecondStopFollowUp({ followup_included: true })).toBe(true);
    expect(isSecondStopFollowUp({ service_type: 'Cockroach Treatment', notes: 'Treatment 2 of 2 included' })).toBe(true);
    expect(isSecondStopFollowUp({ service_type: 'Flea Control Follow-Up' })).toBe(true);
    expect(isSecondStopFollowUp('German Roach Visit 2')).toBe(true);
    expect(isSecondStopFollowUp({ service_type: 'Cockroach Treatment', notes: 'Initial treatment' })).toBe(false);
    expect(isSecondStopFollowUp({ service_type: 'German Cockroach Control Service', notes: 'Inspect kitchen, schedule follow-up in 2 weeks' })).toBe(false);
    expect(isSecondStopFollowUp({ service_type: 'German Cockroach Control Service', notes: 'schedule visit 2 in two weeks' })).toBe(false);
    expect(isSecondStopFollowUp(null)).toBe(false);
  });

  test('isBigJobDefaultDuration warns only for variable big jobs <= 60m', () => {
    expect(isBigJobDefaultDuration('Rodent Exclusion Service', 60)).toBe(true);
    expect(isBigJobDefaultDuration('Bed Bug Treatment Service', 60)).toBe(true);
    expect(isBigJobDefaultDuration('Termite Trenching', 45)).toBe(true);
    expect(isBigJobDefaultDuration('Mosquito Misting System Installation', 60)).toBe(true);
    expect(isBigJobDefaultDuration('Rodent Exclusion Service', 120)).toBe(false);
    expect(isBigJobDefaultDuration('Quarterly Pest Control Service', 60)).toBe(false);
    expect(isBigJobDefaultDuration('Rodent Exclusion Service', 0)).toBe(false);
  });
});
