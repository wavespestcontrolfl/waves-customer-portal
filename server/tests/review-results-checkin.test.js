'use strict';

const { countSegments } = require('../services/messaging/segment-counter');
const { normalizeGsmPunctuation } = require('../services/messaging/gsm-normalize');
const OUTREACH = require('../services/review-outreach-templates');
const Checkin = require('../services/review-results-checkin');
const { etParts } = require('../utils/datetime-et');

const SENSITIVE_INDOOR_RE = /\b(?:cock)?roach(?:es)?|palmetto\s*bugs?|bed\s*bugs?|rats?|mice|mouse|rodents?|fleas?\b/i;

function makeMockDb(tables = {}) {
  return (tableRaw) => {
    const table = String(tableRaw).split(/\s+as\s+/i)[0].trim();
    const rows = Array.isArray(tables[table]) ? [...tables[table]] : [];
    const chain = {
      _rows: rows,
      leftJoin() { return chain; },
      where(cond, opOrVal, maybeVal) {
        if (typeof cond === 'object' && cond !== null) {
          chain._rows = chain._rows.filter((r) => Object.entries(cond).every(([k, v]) => {
            const col = k.includes('.') ? k.split('.').pop() : k;
            return r[col] === v;
          }));
        } else if (typeof cond === 'string' && maybeVal !== undefined) {
          const col = cond.includes('.') ? cond.split('.').pop() : cond;
          if (opOrVal === '!=') chain._rows = chain._rows.filter((r) => r[col] !== maybeVal);
          if (opOrVal === '>=') chain._rows = chain._rows.filter((r) => new Date(r[col]).getTime() >= new Date(maybeVal).getTime());
          if (opOrVal === '<=') chain._rows = chain._rows.filter((r) => String(r[col]) <= String(maybeVal));
        } else if (typeof cond === 'string' && opOrVal !== undefined) {
          const col = cond.includes('.') ? cond.split('.').pop() : cond;
          chain._rows = chain._rows.filter((r) => r[col] === opOrVal);
        }
        return chain;
      },
      whereIn(colRaw, vals) {
        const col = colRaw.includes('.') ? colRaw.split('.').pop() : colRaw;
        chain._rows = chain._rows.filter((r) => vals.includes(r[col]));
        return chain;
      },
      whereNull(colRaw) {
        const col = colRaw.includes('.') ? colRaw.split('.').pop() : colRaw;
        chain._rows = chain._rows.filter((r) => r[col] == null);
        return chain;
      },
      whereNotNull(colRaw) {
        const col = colRaw.includes('.') ? colRaw.split('.').pop() : colRaw;
        chain._rows = chain._rows.filter((r) => r[col] != null);
        return chain;
      },
      whereRaw() { return chain; },
      modify() { return chain; },
      orderBy(colRaw, dir = 'asc') {
        const col = colRaw.includes('.') ? colRaw.split('.').pop() : colRaw;
        chain._rows.sort((a, b) => {
          const av = new Date(a[col]).getTime() || 0;
          const bv = new Date(b[col]).getTime() || 0;
          return dir === 'desc' ? bv - av : av - bv;
        });
        return chain;
      },
      select() { return chain; },
      first() { return Promise.resolve(chain._rows[0] || null); },
      then(resolve, reject) { return Promise.resolve(chain._rows).then(resolve, reject); },
      catch(fn) { return Promise.resolve(chain._rows).catch(fn); },
    };
    return chain;
  };
}

describe('Results-first check-in templates & GSM-7 contract', () => {
  test('every check-in template fits 1 GSM-7 segment, asks both sides, has no review link, and avoids sensitive indoor pest names', () => {
    expect(OUTREACH.CHECKIN_TEMPLATE_KEYS.length).toBe(5);
    for (const key of OUTREACH.CHECKIN_TEMPLATE_KEYS) {
      const tpl = OUTREACH.getOutreachTemplate(key);
      expect(tpl).toBeTruthy();
      expect(OUTREACH.isAskTemplate(key)).toBe(false);
      expect(OUTREACH.NO_LINK_TEMPLATE_KEYS).toContain(key);
      expect(OUTREACH.CAP_EXEMPT_TEMPLATE_KEYS).toContain(key);
      expect(tpl.body).not.toContain('{review_url}');
      expect(tpl.body).not.toMatch(/google\s+review/i);
      expect(tpl.body).toMatch(/\bWaves\b/);
      expect(tpl.body).not.toMatch(/Waves Pest Control/i);
      expect(tpl.body).toMatch(/\bor\b/i);
      expect(SENSITIVE_INDOOR_RE.test(tpl.body)).toBe(false);

      const rendered = normalizeGsmPunctuation(OUTREACH.renderOutreachBody(tpl.body, { first: 'Christopher2' }));
      const seg = countSegments(rendered);
      expect({ key, encoding: seg.encoding, segments: seg.segmentCount }).toEqual({ key, encoding: 'GSM_7', segments: 1 });
    }
  });

  test('pickOnetimeCheckinTemplateKey routes bee/wasp, rodent, sensitive indoor pests, and general pest safely', () => {
    expect(Checkin.pickOnetimeCheckinTemplateKey({ serviceKey: 'bee_wasp_removal' })).toBe('checkin_bee_wasp');
    expect(Checkin.pickOnetimeCheckinTemplateKey({ serviceType: 'Mud Dauber Nest Removal' })).toBe('checkin_bee_wasp');
    expect(Checkin.pickOnetimeCheckinTemplateKey({ serviceKey: 'rodent_trapping' })).toBe('checkin_rodent_final');
    expect(Checkin.pickOnetimeCheckinTemplateKey({ serviceKey: 'cockroach_control' })).toBe('checkin_onetime_general');
    expect(Checkin.pickOnetimeCheckinTemplateKey({ serviceKey: 'bed_bug_treatment' })).toBe('checkin_onetime_general');
    expect(Checkin.pickOnetimeCheckinTemplateKey({ serviceKey: 'one_time_pest' })).toBe('checkin_onetime_pest');
  });
});

describe('GATE_REVIEW_CHECKIN_ONETIME & GATE_REVIEW_CHECKIN_RECURRING_PEST plan selection', () => {
  test('is a strict no-op when both dark gates are off', async () => {
    const db = makeMockDb({
      scheduled_services: [{ id: 'v1', customer_id: 'c1', is_recurring: false, service_key: 'bee_wasp_removal', service_type: 'Bee & Wasp Removal' }],
    });
    const base = { plan: OUTREACH.DEFAULT_SEQUENCE_PLAN };
    const out = await Checkin.applyResultsCheckinPlan({
      resolved: base, db, customerId: 'c1', scheduledServiceId: 'v1', env: {},
    });
    expect(out.plan).toBe(OUTREACH.DEFAULT_SEQUENCE_PLAN);
  });

  test('GATE_REVIEW_CHECKIN_ONETIME switches one-time & final multi-visit to Day-3 10 AM check-in -> Day-5 10 AM ask (SMS only, no Day-8 email)', async () => {
    const db = makeMockDb({
      scheduled_services: [{ id: 'v1', customer_id: 'c1', is_recurring: false, service_key: 'bee_wasp_removal', service_type: 'Bee & Wasp Removal' }],
    });
    const out = await Checkin.applyResultsCheckinPlan({
      resolved: { plan: OUTREACH.DEFAULT_SEQUENCE_PLAN, seriesFinal: false },
      db, customerId: 'c1', scheduledServiceId: 'v1',
      env: { GATE_REVIEW_CHECKIN_ONETIME: 'true' },
    });
    expect(out.plan).toEqual([
      { day: 3, channel: 'sms', templateKey: 'checkin_bee_wasp', sendHourET: 10 },
      { day: 5, channel: 'sms', templateKey: 'day0_ask', sendHourET: 10 },
    ]);
  });

  test('GATE_REVIEW_CHECKIN_RECURRING_PEST switches Recurring Pest Visit 1 to Day-5 check-in -> Day-8 ask, and leaves Visit 2+ & Lawn quiet', async () => {
    const v1Db = makeMockDb({
      scheduled_services: [
        { id: 'v1', customer_id: 'c1', status: 'completed', is_recurring: true, is_callback: false, scheduled_date: '2026-12-18', service_key: 'pest_control', service_type: 'Quarterly Pest Control' },
      ],
      service_records: [],
    });
    const v1Out = await Checkin.applyResultsCheckinPlan({
      resolved: { plan: OUTREACH.RECURRING_SEQUENCE_PLAN },
      db: v1Db, customerId: 'c1', scheduledServiceId: 'v1',
      env: { GATE_REVIEW_CHECKIN_RECURRING_PEST: 'true' },
    });
    expect(v1Out.plan).toMatchObject([
      { day: 5, channel: 'sms', templateKey: 'checkin_recurring_pest_v1', sendHourET: 10 },
      { day: 8, channel: 'sms', templateKey: 'day0_ask', sendHourET: 10 },
    ]);

    const v2Db = makeMockDb({
      scheduled_services: [
        { id: 'v0', customer_id: 'c1', status: 'completed', is_recurring: true, is_callback: false, scheduled_date: '2026-09-15', service_key: 'pest_control', service_type: 'Quarterly Pest Control' },
        { id: 'v2', customer_id: 'c1', status: 'completed', is_recurring: true, is_callback: false, scheduled_date: '2026-12-18', service_key: 'pest_control', service_type: 'Quarterly Pest Control' },
      ],
      service_records: [{ scheduled_service_id: 'v0', structured_notes: { visitOutcome: 'completed' } }],
    });
    const v2Out = await Checkin.applyResultsCheckinPlan({
      resolved: { plan: OUTREACH.RECURRING_SEQUENCE_PLAN },
      db: v2Db, customerId: 'c1', scheduledServiceId: 'v2',
      env: { GATE_REVIEW_CHECKIN_RECURRING_PEST: 'true' },
    });
    expect(v2Out.plan).toBe(OUTREACH.RECURRING_SEQUENCE_PLAN);

    const lawnDb = makeMockDb({
      scheduled_services: [
        { id: 'l1', customer_id: 'c2', status: 'completed', is_recurring: true, is_callback: false, scheduled_date: '2026-12-18', service_key: 'lawn_care', service_type: 'Lawn Care' },
      ],
      service_records: [],
    });
    const lawnOut = await Checkin.applyResultsCheckinPlan({
      resolved: { plan: OUTREACH.RECURRING_SEQUENCE_PLAN },
      db: lawnDb, customerId: 'c2', scheduledServiceId: 'l1',
      env: { GATE_REVIEW_CHECKIN_RECURRING_PEST: 'true' },
    });
    expect(lawnOut.plan).toBe(OUTREACH.RECURRING_SEQUENCE_PLAN);
  });

  test('email-only customers do not get an email-fallback plan bypass (email review requests are off)', async () => {
    const db = makeMockDb({
      customers: [{ id: 'c-email', phone: null, email: 'pat@example.com' }],
      notification_prefs: [{ customer_id: 'c-email', sms_enabled: false, email_enabled: true }],
      scheduled_services: [{ id: 'v1', customer_id: 'c-email', is_recurring: false, service_key: 'one_time_pest', service_type: 'One-Time Pest Control' }],
    });
    const out = await Checkin.applyResultsCheckinPlan({
      resolved: { plan: OUTREACH.DEFAULT_SEQUENCE_PLAN },
      db, customerId: 'c-email', scheduledServiceId: 'v1',
      env: { GATE_REVIEW_CHECKIN_ONETIME: 'true' },
    });
    expect(out.plan.every((step) => step.channel === 'sms')).toBe(true);
    expect(out.plan).toHaveLength(2);
  });

  test('Wrap-up custom overrides, customTimingOverride, and customerRequested bypass automatic check-in replacement', async () => {
    const db = makeMockDb({
      scheduled_services: [{ id: 'v1', customer_id: 'c1', is_recurring: false, service_key: 'one_time_pest', service_type: 'One-Time Pest Control' }],
    });
    const base = { plan: OUTREACH.DEFAULT_SEQUENCE_PLAN };
    const withCustom = await Checkin.applyResultsCheckinPlan({
      resolved: base, db, customerId: 'c1', scheduledServiceId: 'v1',
      askContext: { reviewCustomNote: 'mud daubers on porch' },
      env: { GATE_REVIEW_CHECKIN_ONETIME: 'true' },
    });
    expect(withCustom.plan).toBe(OUTREACH.DEFAULT_SEQUENCE_PLAN);

    const withTiming = await Checkin.applyResultsCheckinPlan({
      resolved: base, db, customerId: 'c1', scheduledServiceId: 'v1',
      askContext: { customTimingOverride: true },
      env: { GATE_REVIEW_CHECKIN_ONETIME: 'true' },
    });
    expect(withTiming.plan).toBe(OUTREACH.DEFAULT_SEQUENCE_PLAN);

    const withReq = await Checkin.applyResultsCheckinPlan({
      resolved: base, db, customerId: 'c1', scheduledServiceId: 'v1',
      customerRequested: { by: 'customer' },
      env: { GATE_REVIEW_CHECKIN_ONETIME: 'true' },
    });
    expect(withReq.plan).toBe(OUTREACH.DEFAULT_SEQUENCE_PLAN);
  });

  test('computeCheckinStepSendAtET schedules Day-3 and Day-5 steps at 10:00 AM ET', () => {
    const baseDate = new Date('2026-12-18T19:30:00Z'); // 2:30 PM ET Friday
    const day3 = Checkin.computeCheckinStepSendAtET({ baseDate, dayOffset: 3, sendHourET: 10, now: baseDate });
    const parts = etParts(day3);
    expect(parts.day).toBe(21);
    expect(parts.hour).toBe(10);
    expect(parts.minute).toBe(0);
  });
});

describe('Deterministic send-time reply hold (14-day max ceiling + 24h praise fallback)', () => {
  const checkinPlan = Checkin.buildOnetimeCheckinPlan({ serviceKey: 'bee_wasp_removal' });
  const checkinSentAt = new Date('2026-12-21T15:00:00Z'); // Day 3 10:00 AM ET
  const seq = { id: 'seq-1', customer_id: 'cust-1', current_step: 1, last_touch_at: checkinSentAt };

  test('silence after check-in lets Day-5 neutral ask send on schedule', async () => {
    const db = makeMockDb({
      review_requests: [{ sequence_id: 'seq-1', template_key: 'checkin_bee_wasp', sent_at: checkinSentAt }],
      sms_log: [],
      admin_alerts: [],
      customer_interactions: [],
    });
    const res = await Checkin.evaluateCheckinReplyHold({ db, seq, plan: checkinPlan, now: new Date('2026-12-23T15:00:00Z') });
    expect(res).toBeNull();
  });

  test('any inbound reply after check-in pauses the Day-5 ask without AI', async () => {
    const replyAt = new Date('2026-12-21T16:10:00Z');
    const db = makeMockDb({
      review_requests: [{ sequence_id: 'seq-1', template_key: 'checkin_bee_wasp', sent_at: checkinSentAt }],
      sms_log: [{ id: 'sms-99', customer_id: 'cust-1', direction: 'inbound', created_at: replyAt }],
      admin_alerts: [],
      customer_interactions: [],
    });
    const now = new Date('2026-12-23T15:00:00Z');
    const res = await Checkin.evaluateCheckinReplyHold({ db, seq, plan: checkinPlan, now });
    expect(res).toMatchObject({ hold: true });
    expect(res.detail.inboundSmsId).toBe('sms-99');
  });

  test('FTC/Google fair-asking guard: unresolved hold releases at 14-day max ceiling', async () => {
    const replyAt = new Date('2026-12-21T16:10:00Z');
    const db = makeMockDb({
      review_requests: [{ sequence_id: 'seq-1', template_key: 'checkin_bee_wasp', sent_at: checkinSentAt }],
      sms_log: [{ id: 'sms-99', customer_id: 'cust-1', direction: 'inbound', created_at: replyAt }],
      admin_alerts: [],
      customer_interactions: [],
    });
    const day14 = new Date(checkinSentAt.getTime() + 14 * 86400000);
    const res = await Checkin.evaluateCheckinReplyHold({ db, seq, plan: checkinPlan, now: day14 });
    expect(res).toBeNull();
  });

  test('24-hour fallback: an untouched open praise card older than 24h in notifications lets scheduled neutral ask proceed', async () => {
    const replyAt = new Date('2026-12-21T16:10:00Z');
    const cardAt = new Date('2026-12-21T16:10:30Z');
    const db = makeMockDb({
      review_requests: [{ sequence_id: 'seq-1', template_key: 'checkin_bee_wasp', sent_at: checkinSentAt }],
      sms_log: [{ id: 'sms-99', customer_id: 'cust-1', direction: 'inbound', created_at: replyAt }],
      notifications: [{ id: 'n1', recipient_type: 'admin', category: 'review_praise_card', done_at: null, created_at: cardAt }],
      customer_interactions: [],
    });
    const after25h = new Date(cardAt.getTime() + 25 * 3600000);
    const res = await Checkin.evaluateCheckinReplyHold({ db, seq, plan: checkinPlan, now: after25h });
    expect(res).toBeNull();
  });

  test('staff marking the inbound notification Done releases the reply hold cleanly', async () => {
    const replyAt = new Date('2026-12-21T16:10:00Z');
    const doneAt = new Date('2026-12-21T18:00:00Z');
    const db = makeMockDb({
      review_requests: [{ sequence_id: 'seq-1', template_key: 'checkin_bee_wasp', sent_at: checkinSentAt }],
      sms_log: [{ id: 'sms-99', customer_id: 'cust-1', direction: 'inbound', created_at: replyAt }],
      notifications: [{ id: 'n2', recipient_type: 'admin', category: 'inbound_sms', done_at: doneAt, done_by: 'admin-1', created_at: replyAt }],
      customer_interactions: [],
    });
    const res = await Checkin.evaluateCheckinReplyHold({ db, seq, plan: checkinPlan, now: new Date('2026-12-23T15:00:00Z') });
    expect(res).toBeNull();
  });
});

describe('One-Time Pest plan-offer Day-7 shift (GATE_REVIEW_CHECKIN_ONETIME)', () => {
  test('activeOfferWindow moves FIRST_DAY from 3 to 7 only when GATE_REVIEW_CHECKIN_ONETIME is true', () => {
    const OneTimeOffer = require('../services/onetime-plan-offer');
    expect(OneTimeOffer.activeOfferWindow({})).toEqual({ first: 3, last: 14 });
    expect(OneTimeOffer.activeOfferWindow({ GATE_REVIEW_CHECKIN_ONETIME: 'true' })).toEqual({ first: 7, last: 14 });
  });
});
