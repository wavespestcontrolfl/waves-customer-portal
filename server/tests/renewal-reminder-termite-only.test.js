jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
// The office bells have their own suites; this one is about the other legs.
jest.mock('../services/prepay-year-end-bell', () => ({ runPrepayYearEndBell: jest.fn(async () => ({ raised: 0, closed: 0 })) }));
jest.mock('../services/termite-bond-ask', () => ({ runTermiteBondBell: jest.fn(async () => ({ raised: 0, closed: 0 })) }));
jest.mock('../services/annual-prepay-renewals', () => ({ activatePaidPendingTerms: jest.fn(async () => {}), checkAndSend: jest.fn() }));

const db = require('../models/db');
const renewalReminder = require('../services/workflows/renewal-reminder');

// OWNER RULING (2026-12-24): no customer gets a text or email that a termite plan, a termite bond or a prepaid
// year is ending. The technician asks in person and the office gets a bell.
test('the daily run notifies no customer and still rings both office bells', async () => {
  await expect(renewalReminder.checkAndSend()).resolves.toEqual({ sent: 0 });
  const Prepay = require('../services/annual-prepay-renewals');
  expect(Prepay.activatePaidPendingTerms).toHaveBeenCalledTimes(1);
  expect(Prepay.checkAndSend).not.toHaveBeenCalled();
  expect(require('../services/messaging/send-customer-message').sendCustomerMessage).not.toHaveBeenCalled();
  expect(db).not.toHaveBeenCalled();
  expect(require('../services/prepay-year-end-bell').runPrepayYearEndBell).toHaveBeenCalledTimes(1);
  expect(require('../services/termite-bond-ask').runTermiteBondBell).toHaveBeenCalledTimes(1);
});

// Codex #4971 r8 P2: the termite renewal leg logs whenever the sweep did ANY
// action — every non-scan counter the sweep returns, never a hand-picked
// subset — and the log line carries every counter.
describe('termite renewal leg activity keys', () => {
  const { TERMITE_RENEWAL_ACTIVITY_KEYS, runTermiteRenewalChargeLeg } = renewalReminder._private;
  const logger = require('../services/logger');
  const Charge = require('../services/termite-annual-renewal-charge');
  let sweepSpy;
  const savedGate = process.env.GATE_TERMITE_ANNUAL_PLAN;
  afterEach(() => {
    if (sweepSpy) sweepSpy.mockRestore();
    sweepSpy = null;
    if (savedGate === undefined) delete process.env.GATE_TERMITE_ANNUAL_PLAN;
    else process.env.GATE_TERMITE_ANNUAL_PLAN = savedGate;
  });

  async function sweepCounters() {
    delete process.env.GATE_TERMITE_ANNUAL_PLAN; // gate off: the sweep returns its zeroed counts object untouched
    const counts = await Charge.runTermiteAnnualRenewalSweep();
    expect(counts.gate).toBe('off');
    return Object.keys(counts).filter((key) => typeof counts[key] === 'number');
  }

  test('every action counter the sweep returns (all but *Scanned) is an activity key, and nothing else is', async () => {
    const numeric = await sweepCounters();
    const actions = numeric.filter((key) => !key.endsWith('Scanned'));
    expect([...TERMITE_RENEWAL_ACTIVITY_KEYS].sort()).toEqual([...actions].sort());
  });

  test.each(['withdrawn', 'latePaidBelled', 'reconcilePendingOutcomeResolved', 'reconcileSkipped'])(
    'a run whose only work is %s logs every counter', async (key) => {
      const numeric = await sweepCounters();
      const zeroed = Object.fromEntries(numeric.map((k) => [k, 0]));
      sweepSpy = jest.spyOn(Charge, 'runTermiteAnnualRenewalSweep').mockResolvedValue({ ...zeroed, [key]: 1, gate: 'on' });
      logger.info.mockClear();
      await runTermiteRenewalChargeLeg();
      expect(logger.info).toHaveBeenCalledTimes(1);
      const [line] = logger.info.mock.calls[0];
      expect(line).toContain(`${key}=1`);
      for (const k of numeric) expect(line).toContain(`${k}=`);
    },
  );

  test('a quiet night (scans only) logs nothing', async () => {
    const numeric = await sweepCounters();
    const scansOnly = Object.fromEntries(numeric.map((k) => [k, k.endsWith('Scanned') ? 5 : 0]));
    sweepSpy = jest.spyOn(Charge, 'runTermiteAnnualRenewalSweep').mockResolvedValue({ ...scansOnly, gate: 'on' });
    logger.info.mockClear();
    await runTermiteRenewalChargeLeg();
    expect(logger.info).not.toHaveBeenCalled();
  });
});
