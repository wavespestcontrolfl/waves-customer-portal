/**
 * Unit and guard tests for Post-visit Follow-Up & Custom Review Composer
 * (server/services/post-visit-followup.js, GATE_VISIT_FOLLOWUP_COMPOSER).
 */
const featureGates = require('../config/feature-gates');
const postVisitFollowup = require('../services/post-visit-followup');
const { resolvePolicy } = require('../services/messaging/policy');
const deferredRegistry = require('../services/messaging/deferred-replay-registry');

const {
  normalizeComposerText,
  buildGreeting,
  composerCopyViolations,
  nextValidSendDayET,
  computeDelayedSendAtET,
  validateVisitComposerPayload,
  recheckPostVisitFollowup,
  resolveCustomReviewBodyAtSend,
} = postVisitFollowup;

function makeMockConn({ svc, newerVisit = null, customer = { id: 'cust-1', phone: '+19415550100', deleted_at: null }, inboundSince = [], recentInbound = [] } = {}) {
  let smsCall = 0;
  let ssCall = 0;
  return (table) => {
    const chain = {
      where(arg) { if (typeof arg === 'function') arg.call(chain); return chain; },
      whereIn() { return chain; },
      whereRaw() { return chain; },
      orWhereRaw() { return chain; },
      whereNot() { return chain; },
      orderBy() { return chain; },
      limit() { return chain; },
      first() {
        if (table === 'scheduled_services') {
          ssCall += 1;
          return Promise.resolve(ssCall === 1 ? svc : newerVisit);
        }
        if (table === 'customers') return Promise.resolve(customer);
        return Promise.resolve(null);
      },
      select() {
        if (table === 'sms_log') {
          smsCall += 1;
          return Promise.resolve(smsCall === 1 ? inboundSince : recentInbound);
        }
        return Promise.resolve([]);
      },
    };
    return chain;
  };
}

describe('post-visit-followup composer (GATE_VISIT_FOLLOWUP_COMPOSER)', () => {
  const savedGate = process.env.GATE_VISIT_FOLLOWUP_COMPOSER;
  const savedSeqGate = process.env.GATE_REVIEW_SEQUENCES;

  beforeEach(() => {
    process.env.GATE_VISIT_FOLLOWUP_COMPOSER = 'true';
    process.env.GATE_REVIEW_SEQUENCES = 'true';
  });

  afterEach(() => {
    if (savedGate === undefined) delete process.env.GATE_VISIT_FOLLOWUP_COMPOSER;
    else process.env.GATE_VISIT_FOLLOWUP_COMPOSER = savedGate;
    if (savedSeqGate === undefined) delete process.env.GATE_REVIEW_SEQUENCES;
    else process.env.GATE_REVIEW_SEQUENCES = savedSeqGate;
  });

  describe('gate strictness and messaging policy registration', () => {
    test('GATE_VISIT_FOLLOWUP_COMPOSER is strict === "true" and dark by default', () => {
      delete process.env.GATE_VISIT_FOLLOWUP_COMPOSER;
      expect(featureGates.visitFollowupComposerLive()).toBe(false);
      for (const bad of ['false', '1', 'TRUE', 'yes', '']) {
        process.env.GATE_VISIT_FOLLOWUP_COMPOSER = bad;
        expect(featureGates.visitFollowupComposerLive()).toBe(false);
      }
      process.env.GATE_VISIT_FOLLOWUP_COMPOSER = 'true';
      expect(featureGates.visitFollowupComposerLive()).toBe(true);
    });

    test('policy.js registers post_visit_followup transactional customer policy', () => {
      const policy = resolvePolicy('customer', 'post_visit_followup');
      expect(policy).toBeTruthy();
      expect(policy.requireConsent).toBe('transactional');
      expect(policy.prefsColumn).toBe('service_completed');
      expect(policy.allowEmoji).toBe(false);
      expect(policy.maxSegments).toBe(2);
    });

    test('deferred-replay-registry registers post_visit_followup recheck and providerPreSendCheck', async () => {
      delete process.env.GATE_VISIT_FOLLOWUP_COMPOSER;
      const recheck = await deferredRegistry.recheckDeferredReplay('post_visit_followup', {
        scheduled_service_id: 'svc-1', customer_id: 'cust-1',
      });
      expect(recheck).toEqual({ eligible: false, reason: 'gate_off' });

      const preCheck = deferredRegistry.deferredProviderPreSendCheck('post_visit_followup', {
        scheduled_service_id: 'svc-1', customer_id: 'cust-1',
      });
      expect(typeof preCheck).toBe('function');
      const boundary = await preCheck();
      expect(boundary.ok).toBe(false);
      expect(boundary.reason).toBe('gate_off');
      expect(typeof deferredRegistry.dispatchDeferredReplay).toBe('function');
    });

    test('enqueueVisitFollowups stamps requires_registered_dispatch and reports concurrent conflicts', async () => {
      const inserted = [];
      const trx = (table) => {
        const chain = {
          where() { return chain; },
          whereIn() { return chain; },
          whereRaw() { return chain; },
          whereNot() { return chain; },
          orderBy() { return chain; },
          select() {
            return Promise.resolve([{
              id: 'existing-1', message_body: 'Earlier', scheduled_for: new Date('2026-12-10T15:00:00Z'), metadata: { scheduled_service_id: 'other-svc' },
            }]);
          },
          first() { return Promise.resolve(null); },
          insert(row) { inserted.push(row); return { returning: () => Promise.resolve([{ id: `row-${inserted.length}` }]) }; },
        };
        return chain;
      };
      trx.raw = () => Promise.resolve();
      const fakeDb = { transaction: (fn) => fn(trx) };
      const res = await postVisitFollowup.enqueueVisitFollowups({
        customerId: 'cust-1', scheduledServiceId: 'svc-1', serviceRecordId: 'rec-1',
        recipientPhone: '+19415550199', recipientIsAccountHolder: false, fromPhone: '+19412975749', adminUserId: 'admin-1',
        followups: [
          { slot: 1, delayDays: 3, middle: 'Collides with Dec 10', body: 'Collides', scheduledFor: new Date('2026-12-10T15:00:00Z'), expiresAt: new Date('2026-12-13T15:00:00Z') },
          { slot: 2, delayDays: 7, middle: 'Lands on Dec 14', body: 'Clean Dec 14', scheduledFor: new Date('2026-12-14T15:00:00Z'), expiresAt: new Date('2026-12-17T15:00:00Z') },
        ],
      }, fakeDb);
      expect(res.queued).toBe(1);
      expect(res.skipped).toEqual([{ slot: 1, day: '2026-12-10', reason: 'same_day_conflict' }]);
      expect(inserted).toHaveLength(1);
      expect(inserted[0].admin_user_id).toBeNull();
      const meta = JSON.parse(inserted[0].metadata);
      expect(meta.requires_registered_dispatch).toBe(true);
      expect(meta.recipient_role).toBe('service_contact');
      expect(meta.refresh_customer_phone).toBe(false);

      // P2 regression: a terminal row (blocked/cancelled/failed) for the same visit+slot consumes the slot on retry.
      let seenStatuses = null;
      const retryInserted = [];
      const retryTrx = () => {
        const chain = {
          where() { return chain; },
          whereIn(_col, vals) { seenStatuses = vals; return chain; },
          whereRaw() { return chain; },
          whereNot() { return chain; },
          orderBy() { return chain; },
          select() { return Promise.resolve([]); },
          first() { return Promise.resolve({ id: 'blocked-slot-1' }); },
          insert(row) { retryInserted.push(row); return { returning: () => Promise.resolve([{ id: 'should-not-insert' }]) }; },
        };
        return chain;
      };
      retryTrx.raw = () => Promise.resolve();
      const retryRes = await postVisitFollowup.enqueueVisitFollowups({
        customerId: 'cust-1', scheduledServiceId: 'svc-1', serviceRecordId: 'rec-1',
        recipientPhone: '+19415550100', recipientIsAccountHolder: true, fromPhone: '+19412975749', adminUserId: 'admin-1',
        followups: [{ slot: 1, delayDays: 3, middle: 'Checking in.', body: 'Checking in.', scheduledFor: new Date('2026-12-10T15:00:00Z'), expiresAt: new Date('2026-12-13T15:00:00Z') }],
      }, { transaction: (fn) => fn(retryTrx) });
      expect(seenStatuses).toEqual(expect.arrayContaining(['blocked', 'cancelled', 'failed']));
      expect(retryRes.queued).toBe(0);
      expect(retryInserted).toHaveLength(0);
    });
  });

  describe('text compliance, normalization, and GSM-7 segment caps', () => {
    test('accepts Anita K. lanai review ask in 1 GSM-7 segment and Charles B. mosquito follow-up', () => {
      const anita = composerCopyViolations('Swept the spider webs around your lanai', {
        kind: 'review_ask',
        firstName: 'Anita',
        techName: 'Adam',
        closing: 'Mind dropping a quick review?',
        now: new Date('2026-12-07T16:00:00Z'),
      });
      expect(anita.ok).toBe(true);
      expect(anita.segmentCount).toBe(1);
      expect(anita.charCount).toBeLessThanOrEqual(160);
      expect(anita.rendered).toContain("Hi Anita, it's Adam from Waves. Swept the spider webs around your lanai.");

      const charles = composerCopyViolations('Checking in on the mosquitoes around your patio - feel free to reply if you spot any biting', {
        kind: 'follow_up',
        firstName: 'Charles',
        techName: 'Adam',
        delayDays: 7,
        now: new Date('2026-12-07T16:00:00Z'),
      });
      expect(charles.ok).toBe(true);
      expect(charles.segmentCount).toBeLessThanOrEqual(2);
      expect(charles.rendered).not.toContain('review');
    });

    test('normalizes smart punctuation to GSM-7 and blocks non-GSM symbols and emojis', () => {
      expect(normalizeComposerText('Cleared the patio — spiders’ webs…')).toBe("Cleared the patio - spiders' webs...");
      const emoji = composerCopyViolations('Cleared your lanai 🕷️', { kind: 'follow_up', firstName: 'Anita' });
      expect(emoji.ok).toBe(false);
      expect(emoji.errors.join(' ')).toMatch(/emoji/i);
    });

    test('hard-blocks every banned compliance pattern and access-code wording', () => {
      const badCases = [
        ['Please leave a Google review when you can', /Google review/i],
        ['Everything is pet-safe now around the yard', /safety or EPA/i],
        ['EPA approved barrier went down around the house', /safety or EPA/i],
        ['Wait 30 minutes for the spray to dry', /drying, re-entry/i],
        ['Keep your pets inside after treatment', /pet or family access/i],
        ['Reply for $25 off your next visit', /dollar amounts/i],
        ['Get a free treatment next month', /dollar amounts/i],
        ['We guarantee no spiders will come back', /guarantee/i],
        ['Leave us a 5-star review if you can', /5-star/i],
        ['If you are happy with the lanai please share feedback', /satisfaction/i],
        ['Thanks from Waves Pest Control', /Waves/i],
        ['Hope the yard looks better - Adam', /sign the text/i],
        ['Check out https://example.com for tips', /links/i],
        ['Call 941-297-5749 anytime', /phone numbers/i],
        ['Checked [issue] on the patio', /placeholders/i],
        ['Used gate code 4821 to get into the backyard', /restricted/i],
        ['Got those spider webs cleared around your lanai', /cleared/i],
      ];
      for (const [text, expectedErr] of badCases) {
        const res = composerCopyViolations(text, { kind: 'follow_up', firstName: 'Anita' });
        expect(res.ok).toBe(false);
        expect(res.errors.join(' ')).toMatch(expectedErr);
      }
    });

    test('blocks review ask exceeding 1 GSM-7 segment and follow-up exceeding 2 segments', () => {
      const longReview = composerCopyViolations(
        'We swept every spider web along the lanai screen and treated all perimeter entry points around the garage and patio',
        { kind: 'review_ask', firstName: 'Anita', techName: 'Adam', closing: 'Mind dropping a quick review?' },
      );
      expect(longReview.ok).toBe(false);
      expect(longReview.errors.join(' ')).toMatch(/1 text part/i);

      const longFollowup = composerCopyViolations('Checking in on the mosquitoes around the patio. '.repeat(8), {
        kind: 'follow_up', firstName: 'Charles', techName: 'Adam',
      });
      expect(longFollowup.ok).toBe(false);
      expect(longFollowup.errors.join(' ')).toMatch(/2 text parts/i);
    });

    test('warns (does not block) when "today" appears on delayed or late-evening texts', () => {
      const delayed = composerCopyViolations('Swept the spider webs around your lanai today', {
        kind: 'follow_up', firstName: 'Anita', delayDays: 3, now: new Date('2026-12-07T16:00:00Z'),
      });
      expect(delayed.ok).toBe(true);
      expect(delayed.warnings.length).toBe(1);

      const evening = composerCopyViolations('Swept the spider webs around your lanai today', {
        kind: 'follow_up', firstName: 'Anita', delayDays: 0, now: new Date('2026-12-08T00:30:00Z'), // 7:30 PM ET
      });
      expect(evening.ok).toBe(true);
      expect(evening.warnings.length).toBe(1);
    });

    test('buildGreeting falls back cleanly for missing or oversized names', () => {
      expect(buildGreeting({ firstName: '', techName: '' })).toBe("Hi, it's Waves.");
      expect(buildGreeting({ firstName: 'Anita', techName: 'Adam' })).toBe("Hi Anita, it's Adam from Waves.");
      expect(buildGreeting({ firstName: 'AVeryLongCustomerFirstNameBeyondTwentyChars', techName: 'Adam' }))
        .toBe("Hi, it's Adam from Waves.");
    });
  });

  describe('ET scheduling math (service-date anchor, Sundays, Big-6 holidays)', () => {
    test('skips Sunday and Big-6 holidays', () => {
      expect(nextValidSendDayET('2026-12-13')).toBe('2026-12-14'); // Sunday -> Monday
      expect(nextValidSendDayET('2026-12-25')).toBe('2026-12-26'); // Christmas -> Dec 26
      expect(nextValidSendDayET('2026-11-26')).toBe('2026-11-27'); // Thanksgiving -> Friday
    });

    test('anchors delayed sends to worked serviceDate at 10:00 AM ET and handles Now (+10m)', () => {
      const now = new Date('2026-12-07T15:00:00Z');
      const nowSend = computeDelayedSendAtET({ baseDate: '2026-12-07', delayDays: 0, now });
      expect(nowSend.getTime()).toBe(now.getTime() + 10 * 60 * 1000);

      const day7 = computeDelayedSendAtET({ baseDate: '2026-12-07', delayDays: 7, now });
      expect(day7.toISOString()).toBe('2026-12-14T15:00:00.000Z'); // 10:00 AM EST

      const day6Sunday = computeDelayedSendAtET({ baseDate: '2026-12-07', delayDays: 6, now });
      expect(day6Sunday.toISOString()).toBe('2026-12-14T15:00:00.000Z'); // Sun Dec 13 -> Mon Dec 14
    });

    test('rejects out-of-range or non-integer wait days', () => {
      expect(() => computeDelayedSendAtET({ delayDays: -1 })).toThrow(/0 to 30/);
      expect(() => computeDelayedSendAtET({ delayDays: 31 })).toThrow(/0 to 30/);
      expect(() => computeDelayedSendAtET({ delayDays: 2.5 })).toThrow(/0 to 30/);
    });
  });

  describe('payload validation: admin-only, gate-off, cap=2, collision guard', () => {
    const baseNow = new Date('2026-12-07T15:00:00Z');

    test('no-ops completely when GATE_VISIT_FOLLOWUP_COMPOSER is OFF', () => {
      delete process.env.GATE_VISIT_FOLLOWUP_COMPOSER;
      const plan = validateVisitComposerPayload({
        body: { reviewCustomNote: 'Bad Google review', visitFollowups: [{ delayDays: 7, text: 'hi' }] },
        actor: { techRole: 'technician' },
        requestReview: true,
        now: baseNow,
      });
      expect(plan).toEqual({ active: false, reviewCustomNote: null, reviewDelayDays: null, reviewSendAt: null, followups: [] });
    });

    test('blocks non-admin with 403 when composer inputs are submitted', () => {
      expect(() => validateVisitComposerPayload({
        body: { visitFollowups: [{ delayDays: 7, text: 'How are the mosquitoes looking?' }] },
        actor: { techRole: 'technician' },
        requestReview: false,
        now: baseNow,
      })).toThrow(/admin access/i);
    });

    test('allows independent follow-ups even when customer already reviewed (requestReview=false)', () => {
      const plan = validateVisitComposerPayload({
        body: {
          reviewCustomNote: 'Ignored because review is off',
          visitFollowups: [{ delayDays: 7, text: 'How are the mosquitoes looking around the pool?' }],
        },
        actor: { techRole: 'admin' },
        requestReview: false,
        serviceDate: '2026-12-07',
        firstName: 'Charles',
        techName: 'Adam',
        now: baseNow,
      });
      expect(plan.reviewCustomNote).toBeNull();
      expect(plan.followups).toHaveLength(1);
      expect(plan.followups[0].delayDays).toBe(7);
      expect(plan.followups[0].scheduledFor.toISOString()).toBe('2026-12-14T15:00:00.000Z');
    });

    test('enforces max 2 pending follow-ups per customer including existing queued rows', () => {
      expect(() => validateVisitComposerPayload({
        body: {
          visitFollowups: [
            { delayDays: 3, text: 'Checking in on the lanai.' },
            { delayDays: 10, text: 'Second check-in on the patio.' },
          ],
        },
        actor: { techRole: 'admin' },
        serviceDate: '2026-12-07',
        pendingFollowups: [{ id: 'old-1', scheduledFor: '2026-12-15T15:00:00.000Z' }],
        now: baseNow,
      })).toThrow(/Maximum 2 pending follow-up/i);
    });

    test('blocks same-day collision with delayed review ask or another follow-up', () => {
      expect(() => validateVisitComposerPayload({
        body: {
          reviewDelayDays: 7,
          reviewCustomNote: 'Swept the spider webs in your lanai',
          visitFollowups: [{ delayDays: 7, text: 'Checking in on the lanai.' }],
        },
        actor: { techRole: 'admin' },
        requestReview: true,
        serviceDate: '2026-12-07',
        firstName: 'Anita',
        techName: 'Adam',
        now: baseNow,
      })).toThrow(/same day/i);

      expect(() => validateVisitComposerPayload({
        body: {
          visitFollowups: [
            { delayDays: 6, text: 'Sunday shifts to Monday.' },
            { delayDays: 7, text: 'Monday collides with shifted Sunday.' },
          ],
        },
        actor: { techRole: 'admin' },
        serviceDate: '2026-12-07',
        now: baseNow,
      })).toThrow(/same day/i);
    });

    test('rejects custom review controls when GATE_REVIEW_SEQUENCES is off and ignores follow-ups on backfill', () => {
      delete process.env.GATE_REVIEW_SEQUENCES;
      expect(() => validateVisitComposerPayload({
        body: { reviewCustomNote: 'Swept the spider webs around your lanai' },
        actor: { techRole: 'admin' },
        requestReview: true,
        serviceDate: '2026-12-07',
        now: baseNow,
      })).toThrow(/review sequences/i);

      const backfillPlan = validateVisitComposerPayload({
        body: { visitFollowups: [{ delayDays: 0, text: 'Checking in on the lanai.' }] },
        actor: { techRole: 'admin' },
        requestReview: false,
        allowFollowups: false,
        serviceDate: '2026-12-07',
        now: baseNow,
      });
      expect(backfillPlan.followups).toEqual([]);
    });

    test('persists and restores reviewSendAt across paid-invoice and packet deferral', () => {
      const plan = validateVisitComposerPayload({
        body: { reviewCustomNote: 'Swept the spider webs around your lanai', reviewDelayDays: 7 },
        actor: { techRole: 'admin' },
        requestReview: true,
        serviceDate: '2026-12-07',
        firstName: 'Anita',
        techName: 'Adam',
        now: baseNow,
      });
      const stored = postVisitFollowup.structuredNotesFields(plan);
      expect(stored.reviewSendAt).toBe('2026-12-14T15:00:00.000Z');
      const packetNotes = postVisitFollowup.packetComposerNotes([
        { structured_notes: { requestReview: true } },
        { structured_notes: stored },
      ]);
      const restored = postVisitFollowup.reviewEnrollOverrides(packetNotes);
      expect(restored.firstTouchAtOverride).toBe('2026-12-14T15:00:00.000Z');
      expect(restored.askContext).toEqual({ customMiddle: 'Swept the spider webs around your lanai', customReviewDelayDays: 7 });
      expect(restored.customReviewDelayDays).toBe(7);
    });
  });

  describe('send-time recheck and custom review body resolution', () => {
    const validMeta = {
      scheduled_service_id: 'svc-1',
      customer_id: 'cust-1',
      delay_days: 0,
      enqueued_at: '2026-12-07T15:00:00.000Z',
      expires_at: new Date(Date.now() + 24 * 3600000).toISOString(),
      followup_middle: 'How are the mosquitoes looking around the patio?',
    };
    const completedSvc = { id: 'svc-1', status: 'completed', scheduled_date: '2026-12-07', customer_id: 'cust-1' };

    test('recheckPostVisitFollowup returns eligible:true on clean completed visit', async () => {
      const conn = makeMockConn({ svc: completedSvc });
      expect(await recheckPostVisitFollowup(validMeta, conn)).toEqual({ eligible: true });
    });

    test('recheckPostVisitFollowup blocks on gate_off, expiry, non-completed visit, newer visit, customer reply, and friction', async () => {
      const conn = makeMockConn({ svc: completedSvc });

      delete process.env.GATE_VISIT_FOLLOWUP_COMPOSER;
      expect(await recheckPostVisitFollowup(validMeta, conn)).toEqual({ eligible: false, reason: 'gate_off' });
      process.env.GATE_VISIT_FOLLOWUP_COMPOSER = 'true';

      expect(await recheckPostVisitFollowup({ ...validMeta, expires_at: '2020-01-01T00:00:00.000Z' }, conn))
        .toEqual({ eligible: false, reason: 'expired' });

      expect(await recheckPostVisitFollowup({ ...validMeta, followup_middle: 'Everything is pet-safe' }, conn))
        .toEqual({ eligible: false, reason: 'compliance_blocked' });

      expect(await recheckPostVisitFollowup(validMeta, makeMockConn({ svc: { ...completedSvc, status: 'cancelled' } })))
        .toEqual({ eligible: false, reason: 'visit_not_completed' });

      expect(await recheckPostVisitFollowup(validMeta, makeMockConn({ svc: completedSvc, newerVisit: { id: 'svc-2' } })))
        .toEqual({ eligible: false, reason: 'newer_visit' });

      expect(await recheckPostVisitFollowup(validMeta, makeMockConn({ svc: completedSvc, inboundSince: [{ id: 'in-1' }] })))
        .toEqual({ eligible: false, reason: 'customer_replied' });

      expect(await recheckPostVisitFollowup(validMeta, makeMockConn({
        svc: completedSvc,
        recentInbound: [{ message_body: 'Cancel my service, ants are still everywhere' }],
      }))).toEqual({ eligible: false, reason: 'friction_hold' });

      // Primary archived account must be blocked before send.
      expect(await recheckPostVisitFollowup(validMeta, makeMockConn({
        svc: completedSvc,
        customer: { id: 'cust-1', phone: '+19415550100', deleted_at: '2026-12-08T00:00:00Z' },
      }))).toEqual({ eligible: false, reason: 'customer_archived' });

      // P0 guard: removed, unconsented, or changed secondary service contact must NEVER receive a delayed visit follow-up.
      const scMeta = { ...validMeta, recipient_role: 'service_contact', refresh_customer_phone: false, to_phone: '+19415550199' };
      expect(await recheckPostVisitFollowup(scMeta, makeMockConn({
        svc: completedSvc,
        customer: { id: 'cust-1', phone: '+19415550100', service_contact_phone: null, deleted_at: null },
      }))).toEqual({ eligible: false, reason: 'recipient_no_longer_authorized' });

      expect(await recheckPostVisitFollowup(scMeta, makeMockConn({
        svc: completedSvc,
        customer: { id: 'cust-1', phone: '+19415550100', service_contact_phone: '+19415550199', service_contact_name: 'Tenant', service_contacts_consent_at: '2026-10-01T12:00:00Z', deleted_at: null },
      }))).toEqual({ eligible: true });

      // Phone-less account holder with consented service contact stays authorized when phone still matches.
      expect(await recheckPostVisitFollowup(scMeta, makeMockConn({
        svc: completedSvc,
        customer: { id: 'cust-1', phone: null, service_contact_phone: '+19415550199', service_contact_name: 'Tenant', service_contacts_consent_at: '2026-10-01T12:00:00Z', deleted_at: null },
      }))).toEqual({ eligible: true });
    });

    test('resolveCustomReviewBodyAtSend renders 1-segment template and honors gate-off kill switch', () => {
      const seq = { ask_context: { customMiddle: 'Swept the spider webs around your lanai' } };
      const body = resolveCustomReviewBodyAtSend({
        seq,
        customer: { id: 'c1', first_name: 'Anita' },
        techName: 'Adam',
      });
      expect(body).toContain("Hi Anita, it's Adam from Waves. Swept the spider webs around your lanai.");
      expect(body).toContain('{review_url}');

      delete process.env.GATE_VISIT_FOLLOWUP_COMPOSER;
      expect(resolveCustomReviewBodyAtSend({ seq, customer: { id: 'c1', first_name: 'Anita' }, techName: 'Adam' })).toBeNull();
    });

    test('deferred dispatch forwards service_contact_authorized trust and listPending includes sending rows', async () => {
      const defaultDispatch = jest.fn(async () => ({ sent: true, deliveryOutcome: 'accepted' }));
      await deferredRegistry.dispatchDeferredReplay('post_visit_followup', { recipient_role: 'service_contact' }, defaultDispatch);
      expect(defaultDispatch).toHaveBeenCalledWith({ identityTrustLevel: 'service_contact_authorized' });

      defaultDispatch.mockClear();
      await deferredRegistry.dispatchDeferredReplay('post_visit_followup', { recipient_role: 'primary' }, defaultDispatch);
      expect(defaultDispatch).toHaveBeenCalledWith(undefined);

      let checkedStatuses = null;
      const conn = () => {
        const chain = {
          where() { return chain; },
          whereIn(_col, vals) { checkedStatuses = vals; return chain; },
          whereRaw() { return chain; },
          orderBy() { return chain; },
          select() { return Promise.resolve([]); },
        };
        return chain;
      };
      await postVisitFollowup.listPendingFollowupsForCustomer('cust-1', conn);
      expect(checkedStatuses).toEqual(['scheduled', 'sending']);
    });

    test('prepareForCompletion rejects follow-up when customer has no phone and enqueue ignores mismatched customer', async () => {
      const noPhoneDb = (table) => {
        const chain = {
          leftJoin() { return chain; },
          where() { return chain; },
          whereIn() { return chain; },
          whereRaw() { return chain; },
          orderBy() { return chain; },
          select() { return Promise.resolve([]); },
          first() {
            if (table.startsWith('scheduled_services')) return Promise.resolve({ id: 'svc-1', customer_id: 'cust-1', scheduled_date: '2026-12-07', tech_name: 'Adam' });
            if (table === 'customers') return Promise.resolve({ id: 'cust-1', first_name: 'Charles', phone: null });
            return Promise.resolve(null);
          },
        };
        return chain;
      };
      await expect(postVisitFollowup.prepareForCompletion({
        body: { visitFollowups: [{ text: 'How are the mosquitoes looking?', delayDays: 7 }] },
        actor: { techRole: 'admin', technicianId: 'admin-1' },
        serviceId: 'svc-1',
        database: noPhoneDb,
      })).rejects.toMatchObject({ statusCode: 400, code: 'visit_followup_no_phone' });

      const mismatchRes = await postVisitFollowup.enqueueForCompletedVisit({
        skip: false,
        plan: { preparedCustomerId: 'cust-1', recipientPhone: '+19415550100', followups: [{ slot: 1, delayDays: 7, middle: 'Check', body: 'Check', scheduledFor: new Date(), expiresAt: new Date() }] },
        svc: { id: 'svc-1', customer_id: 'cust-2', cust_phone: '+19415550199' },
        recordId: 'rec-1',
      });
      expect(mismatchRes).toEqual({ queued: 0, ids: [] });
    });
  });
});
