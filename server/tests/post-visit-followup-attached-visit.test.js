/**
 * "Add the visit to this text" (owner 2026-12-20): a Wrap-up follow-up text may name a booked follow-up visit.
 * The line is Waves-written from the live visit; a text never goes out naming a visit that moved or left the schedule.
 */
const postVisitFollowup = require('../services/post-visit-followup');
const timePromise = require('../services/time-promise');

const { attachedVisitLine, validateVisitComposerPayload, recheckPostVisitFollowup } = postVisitFollowup;

const VISIT_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-21T15:30:00.000Z');
const RESERVICE = { id: VISIT_ID, customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2026-12-28', window_start: '08:00:00', is_callback: true };

// scheduled_services answers in call order; customers and sms_log answer "nothing blocks".
function connWith(scheduledServiceRows) {
  const rows = [...scheduledServiceRows];
  return (table) => {
    const chain = {
      where(arg) { if (typeof arg === 'function') arg.call(chain); return chain; },
      whereIn: () => chain, whereRaw: () => chain, orWhereRaw: () => chain, orderBy: () => chain, limit: () => chain,
      first: () => Promise.resolve(table === 'scheduled_services' ? rows.shift() ?? null : table === 'customers' ? { id: 'cust-1', phone: '+19415550100', deleted_at: null } : null),
      select: () => Promise.resolve([]),
    };
    return chain;
  };
}

describe('follow-up text naming a booked visit', () => {
  const savedGate = process.env.GATE_VISIT_FOLLOWUP_COMPOSER;
  let showHour;
  beforeEach(() => {
    process.env.GATE_VISIT_FOLLOWUP_COMPOSER = 'true';
    showHour = true;
    jest.spyOn(timePromise, 'loadTimeDisplay').mockImplementation(async (_conn, visits) => new Map(visits.map((v) => [v.id, { showHour }])));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (savedGate === undefined) delete process.env.GATE_VISIT_FOLLOWUP_COMPOSER; else process.env.GATE_VISIT_FOLLOWUP_COMPOSER = savedGate;
  });

  test('a re-service line names the day and the arrival window the customer may be shown', async () => {
    const visit = await attachedVisitLine(connWith([RESERVICE]), { visitId: VISIT_ID, customerId: 'cust-1', now: NOW });
    expect(visit.line).toBe('Your re-service is set for Mon, Dec 28, arriving between 8:00 AM and 10:00 AM.');
    expect(visit).toMatchObject({ visitId: VISIT_ID, date: '2026-12-28', noun: 're-service' });
  });

  test('a day-only promise keeps the hour out of the line, and a plain visit is not called a re-service', async () => {
    showHour = false;
    const visit = await attachedVisitLine(connWith([{ ...RESERVICE, is_callback: false }]), { visitId: VISIT_ID, customerId: 'cust-1', now: NOW });
    expect(visit.line).toBe('Your visit is set for Mon, Dec 28.');
  });

  test.each([
    ['another customer\'s visit', { ...RESERVICE, customer_id: 'cust-2' }],
    ['a cancelled visit', { ...RESERVICE, status: 'cancelled' }],
    ['a visit in the past', { ...RESERVICE, scheduled_date: '2026-12-20' }],
    ['a visit that does not exist', null],
  ])('%s gets no line', async (_label, row) => {
    expect(await attachedVisitLine(connWith([row]), { visitId: VISIT_ID, customerId: 'cust-1', now: NOW })).toBeNull();
  });

  describe('at completion', () => {
    const line = 'Your re-service is set for Mon, Dec 28, arriving between 8:00 AM and 10:00 AM.';
    const attachedVisits = new Map([[VISIT_ID, { visitId: VISIT_ID, key: '2026-12-28|08:00:00', date: '2026-12-28', line }]]);
    const plan = (item) => validateVisitComposerPayload({
      body: { visitFollowups: [{ attachVisitId: VISIT_ID, ...item }] },
      actor: { techRole: 'admin' }, requestReview: false, serviceDate: '2026-12-21', firstName: 'Sarah', techName: 'Adam', now: NOW, attachedVisits,
    });

    test('the queued text ends with the visit line and remembers which visit it names', () => {
      const [followup] = plan({ delayDays: 0, text: 'We will come back and re-treat the ants along the lanai' }).followups;
      expect(followup.body).toBe(`Hi Sarah, it's Adam from Waves. We will come back and re-treat the ants along the lanai. ${line}`);
      expect(followup).toMatchObject({ attachVisitId: VISIT_ID, attachVisitKey: '2026-12-28|08:00:00' });
    });

    test('a text without the switch is unchanged', () => {
      const out = validateVisitComposerPayload({
        body: { visitFollowups: [{ delayDays: 0, text: 'Thanks for having us out' }] },
        actor: { techRole: 'admin' }, requestReview: false, serviceDate: '2026-12-21', firstName: 'Sarah', techName: 'Adam', now: NOW, attachedVisits,
      });
      expect(out.followups[0].body).toBe("Hi Sarah, it's Adam from Waves. Thanks for having us out.");
      expect(out.followups[0].attachVisitId).toBeUndefined();
    });

    test('a text that would send on or after the visit day is refused', () => {
      expect(() => plan({ delayDays: 7, text: 'See you soon' })).toThrow(/on or after the visit it names/);
    });

    test('a text too long once the visit line is added is refused', () => {
      const long = 'We treated the lanai, the pool cage, the garage door frame and the front entry and will watch the kitchen window closely for you, and we also swept the eaves and knocked down the webs around the back porch lights';
      expect(() => plan({ delayDays: 0, text: long })).toThrow(/too long with the visit line/);
    });
  });

  describe('before the queued text sends', () => {
    const meta = {
      scheduled_service_id: 'svc-1', customer_id: 'cust-1', delay_days: 0, enqueued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600000).toISOString(), followup_middle: 'We will come back and re-treat the ants',
      attach_visit_id: VISIT_ID, attach_visit_key: '2026-12-28|08:00:00',
    };
    const completed = { id: 'svc-1', status: 'completed', scheduled_date: '2026-12-21', customer_id: 'cust-1' };
    const live = { ...RESERVICE, scheduled_date: '2099-12-28' };
    const liveMeta = { ...meta, attach_visit_key: '2099-12-28|08:00:00' };

    test('the visit still on its day and hour lets the text go', async () => {
      expect(await recheckPostVisitFollowup(liveMeta, connWith([completed, null, live]))).toEqual({ eligible: true });
    });

    test.each([
      ['moved to another day', { ...live, scheduled_date: '2099-12-29' }],
      ['moved to another hour', { ...live, window_start: '12:00:00' }],
      ['cancelled', { ...live, status: 'cancelled' }],
      ['gone', null],
    ])('a visit %s stops the text', async (_label, row) => {
      expect(await recheckPostVisitFollowup(liveMeta, connWith([completed, null, row]))).toEqual({ eligible: false, reason: 'attached_visit_changed' });
    });

    test('a text delayed into the visit day does not go, though the visit never moved', async () => {
      const today = require('../utils/datetime-et').etDateString(new Date());
      const todayMeta = { ...meta, attach_visit_key: `${today}|08:00:00` };
      expect(await recheckPostVisitFollowup(todayMeta, connWith([completed, null, { ...live, scheduled_date: today }])))
        .toEqual({ eligible: false, reason: 'attached_visit_day_reached' });
    });
  });
});
