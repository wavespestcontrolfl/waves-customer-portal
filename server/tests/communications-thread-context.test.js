const {
  LIVE_UPCOMING_VISIT_STATUSES,
  loadComposerThreadSupplement,
  loadInlinePendingDrafts,
  loadThreadContext,
} = require('../services/communications-thread-context');

function makeQueryBuilder(result) {
  const builder = {
    leftJoin: jest.fn(() => builder),
    where: jest.fn(() => builder),
    whereNull: jest.fn(() => builder),
    whereNotNull: jest.fn(() => builder),
    whereIn: jest.fn(() => builder),
    whereRaw: jest.fn(() => builder),
    orWhere: jest.fn((fn) => { if (typeof fn === 'function') fn.call(builder); return builder; }),
    orWhereNull: jest.fn(() => builder),
    orWhereRaw: jest.fn(() => builder),
    andWhere: jest.fn((arg) => { if (typeof arg === 'function') arg.call(builder); return builder; }),
    orderBy: jest.fn(() => builder),
    limit: jest.fn(() => builder),
    select: jest.fn(async () => result),
    first: jest.fn(async () => result),
  };
  return builder;
}

describe('communications-thread-context', () => {
  test('returns live upcoming visit and open quote for admin, scopes drafts to active phone, and redacts for technicians', async () => {
    const soonestUpcomingVisit = jest.fn(async () => ({
      id: 'svc-10',
      scheduled_date: '2026-12-04',
      window_start: '09:00',
      window_end: '11:00',
      service_type: 'Quarterly Pest',
    }));
    const db = jest.fn((table) => {
      if (table === 'estimates') {
        return makeQueryBuilder({
          id: 'est-22',
          status: 'sent',
          monthly_total: '59.00',
          onetime_total: '0.00',
          created_at: '2026-12-01T15:00:00Z',
        });
      }
      if (table === 'message_drafts as md') {
        return makeQueryBuilder([
          {
            id: 'draft-1',
            intent: 'photo_triage',
            draft_response: 'Thanks for the photo! Looks like chinch bug damage.',
            inbound_message: 'What is eating my grass?',
            context_summary: 'Lawn photo',
            flags: JSON.stringify({ gauge_version: 'v1', assessment_type: 'lawn', assessment_id: 'a-7' }),
            created_at: '2026-12-01T16:00:00Z',
            sms_from_phone: '+19415550111',
            customer_phone: '+19415550111',
          },
          {
            id: 'draft-other-phone',
            intent: 'estimate_clarify',
            draft_response: 'Draft intended for spouse secondary phone.',
            inbound_message: null,
            context_summary: null,
            flags: JSON.stringify({ toPhone: '+19415550999' }),
            created_at: '2026-12-01T15:30:00Z',
            sms_from_phone: null,
            customer_phone: '+19415550111',
          },
        ]);
      }
      return makeQueryBuilder([]);
    });

    const skipElapsedVisit = jest.fn(() => false);
    const adminResult = await loadComposerThreadSupplement({
      db,
      customerId: 'cust-1',
      phoneLast10: '9415550111',
      isTechnician: false,
      soonestUpcomingVisit,
      skipElapsedVisit,
    });
    expect(soonestUpcomingVisit).toHaveBeenCalledWith(['cust-1'], {
      statuses: LIVE_UPCOMING_VISIT_STATUSES,
      skip: skipElapsedVisit,
    });
    expect(LIVE_UPCOMING_VISIT_STATUSES).toEqual(['pending', 'confirmed']);
    expect(adminResult.threadContext).toEqual({
      nextVisit: {
        id: 'svc-10',
        scheduledDate: '2026-12-04',
        windowStart: '09:00',
        windowEnd: '11:00',
        serviceType: 'Quarterly Pest',
      },
      openQuote: {
        id: 'est-22',
        status: 'sent',
        monthlyTotal: 59,
        onetimeTotal: 0,
        createdAt: '2026-12-01T15:00:00Z',
      },
    });
    expect(adminResult.pendingDrafts).toHaveLength(1);
    expect(adminResult.pendingDrafts[0]).toMatchObject({
      id: 'draft-1',
      intent: 'photo_triage',
      recipientPhone: '+19415550111',
      flags: { gauge_version: 'v1', assessment_type: 'lawn', assessment_id: 'a-7' },
    });

    const techResult = await loadComposerThreadSupplement({
      db,
      customerId: 'cust-1',
      phoneLast10: '9415550111',
      isTechnician: true,
      soonestUpcomingVisit,
    });
    expect(techResult.threadContext.nextVisit).not.toBeNull();
    expect(techResult.threadContext.openQuote).toBeNull();
    expect(techResult.pendingDrafts).toEqual([]);
  });

  test('fails open to empty context and empty drafts on query errors', async () => {
    const logger = { warn: jest.fn() };
    const db = jest.fn(() => { throw new Error('db down'); });
    const ctx = await loadThreadContext({
      db,
      customerId: 'cust-1',
      isTechnician: false,
      soonestUpcomingVisit: async () => { throw new Error('schedule error'); },
      logger,
    });
    expect(ctx).toEqual({ nextVisit: null, openQuote: null });
    const drafts = await loadInlinePendingDrafts({
      db,
      customerId: 'cust-1',
      phoneLast10: '9415550111',
      isTechnician: false,
      logger,
    });
    expect(drafts).toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });
});
