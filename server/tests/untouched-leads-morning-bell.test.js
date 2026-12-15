'use strict';

jest.mock('../services/admin-alert-compose', () => {
  const actual = jest.requireActual('../services/admin-alert-compose');
  return { ...actual, raiseAdminAlert: jest.fn() };
});

const { raiseAdminAlert } = require('../services/admin-alert-compose');
const {
  runUntouchedLeadsMorningBell,
  runUntouchedLeadsMorningBellIfDue,
  settleUntouchedLeadsMorningBell,
  isInMorningRunWindowET,
  selectUntouchedLeads,
  composeUntouchedLeadsAlert,
  findTouchedLeadIds,
  KEY_PREFIX,
  PAGE_SIZE,
} = require('../services/untouched-leads-morning-bell');

function makeChain(resultFn, state = {}) {
  const chain = {
    where: jest.fn().mockImplementation(function w(a, b, c) {
      if (typeof a === 'function') a.call(chain, chain);
      else if (typeof a === 'object' && a !== null) Object.assign(state, a);
      else if (c !== undefined) state[a] = c;
      else if (b !== undefined) state[a] = b;
      return chain;
    }),
    whereNull: jest.fn().mockReturnThis(),
    whereNotNull: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNotIn: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    orWhere: jest.fn().mockReturnThis(),
    orWhereIn: jest.fn().mockReturnThis(),
    orWhereNotIn: jest.fn().mockReturnThis(),
    orWhereRaw: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    orderByRaw: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    select: jest.fn().mockImplementation(() => Promise.resolve(resultFn('select', state))),
    first: jest.fn().mockImplementation(() => Promise.resolve(resultFn('first', state))),
    update: jest.fn().mockImplementation((patch) => Promise.resolve(resultFn('update', state, patch))),
  };
  return chain;
}

function makeFakeConn(handlers) {
  const conn = jest.fn((table) => makeChain(handlers[table] || (() => []), { table }));
  conn.raw = jest.fn((sql, binds) => ({ sql, binds }));
  conn.fn = { now: jest.fn(() => 'NOW()') };
  return conn;
}

beforeEach(() => { jest.clearAllMocks(); });

describe('Daily morning untouched-leads bell (24h–14d, cross-channel, $0, zero comms)', () => {
  const NOW = new Date('2026-12-15T13:35:00Z'); // Tuesday 8:35 AM ET

  test('selectUntouchedLeads catches voicemail, website quote, estimate_viewed, and auto-text-only form leads while excluding booked/replied/answered/spam/fresh', () => {
    const leads = [
      { id: 'l-vm', first_name: 'Pat', last_name: 'Caller', phone: '9415550101', customer_id: 'c-vm', lead_type: 'voicemail', first_contact_channel: 'call', status: 'new', service_interest: 'Rodent Control', first_contact_at: '2026-12-13T18:00:00Z' },
      { id: 'l-qw', first_name: 'Sam', last_name: 'Lawn', phone: '9415550102', customer_id: 'c-qw', lead_type: 'quote_wizard', first_contact_channel: 'website_quote', status: 'new', service_interest: 'Recurring Lawn Care', first_contact_at: '2026-12-08T12:00:00Z' },
      { id: 'l-viewed', first_name: 'Casey', last_name: 'Viewed', phone: '9415550109', customer_id: 'c-viewed', lead_type: 'quote_wizard', first_contact_channel: 'website_quote', status: 'estimate_viewed', service_interest: 'Quarterly Pest Control', first_contact_at: '2026-12-09T12:00:00Z' },
      { id: 'l-auto', first_name: 'Kim', last_name: 'Form', phone: '9415550103', customer_id: 'c-auto', lead_type: 'form_submission', first_contact_channel: 'form', status: 'contacted', service_interest: 'One-Time Pest Control', first_contact_at: '2026-12-10T15:00:00Z' },
      { id: 'l-booked', first_name: 'Alex', last_name: 'Booked', phone: '9415550104', customer_id: 'c-booked', lead_type: 'form_submission', first_contact_channel: 'form', status: 'contacted', first_contact_at: '2026-12-11T17:33:00Z' },
      { id: 'l-replied', first_name: 'Taylor', last_name: 'Replied', phone: '9415550105', customer_id: 'c-replied', lead_type: 'form_submission', first_contact_channel: 'form', status: 'contacted', first_contact_at: '2026-12-11T17:00:00Z' },
      { id: 'l-fresh', first_name: 'Fresh', last_name: 'Lead', phone: '9415550106', customer_id: 'c-fresh', lead_type: 'form_submission', first_contact_channel: 'form', status: 'new', first_contact_at: '2026-12-15T01:00:00Z' },
      { id: 'l-spam', first_name: 'Spam', last_name: 'Bot', phone: '9415550107', twilio_call_sid: 'CA-spam', lead_type: 'inbound_call', first_contact_channel: 'call', status: 'new', first_contact_at: '2026-12-12T12:00:00Z' },
      { id: 'l-staff-spam', first_name: 'Staff', last_name: 'Spam', phone: '9415550110', twilio_call_sid: 'CA-staff-spam', lead_type: 'inbound_call', first_contact_channel: 'call', status: 'new', first_contact_at: '2026-12-12T12:00:00Z' },
      { id: 'l-staff-booked', first_name: 'Staff', last_name: 'Booked', phone: '9415550111', twilio_call_sid: 'CA-staff-booked', lead_type: 'inbound_call', first_contact_channel: 'call', status: 'new', first_contact_at: '2026-12-12T12:00:00Z' },
      { id: 'l-answered', first_name: 'Spoke', last_name: 'Caller', phone: '9415550108', twilio_call_sid: 'CA-human', lead_type: 'inbound_call', first_contact_channel: 'call', status: 'contacted', first_contact_at: '2026-12-12T12:00:00Z' },
    ];
    const callLogBySid = new Map([
      ['CA-spam', { disposition: 'spam_discarded', source: 'twilio' }],
      ['CA-staff-spam', { disposition: 'spam', source: 'twilio' }],
      ['CA-staff-booked', { disposition: 'new_lead_booked', source: 'twilio' }],
      ['CA-human', { disposition: 'callback_task_created', source: 'twilio', answered_by: 'human', status: 'completed' }],
    ]);
    const touchedIds = new Set(['l-booked', 'l-replied']);

    const picked = selectUntouchedLeads(leads, { now: NOW, callLogBySid, touchedIds });
    expect(picked.map((l) => l.id)).toEqual(['l-qw', 'l-viewed', 'l-auto', 'l-vm']);

    const alert = composeUntouchedLeadsAlert(picked, NOW);
    expect(alert.spec.action).toBe('4 leads waiting over 24h with no reply');
    expect(alert.detail).toContain('Sam Lawn · website quote');
    expect(alert.detail).toContain('Pat Caller · voicemail');
  });

  test('findTouchedLeadIds respects reopenedAt floor so pre-reopen bookings and quotes do not suppress reopened leads', async () => {
    const leads = [
      { id: 'l-reopen', customer_id: 'c-reopen', estimate_id: 'est-old', phone: '9415550301', first_contact_at: '2026-12-08T12:00:00Z' },
    ];
    const judgeLeadsFn = jest.fn(async () => new Map([
      ['l-reopen', { skip: 'reopened_by_person', reopenedAt: new Date('2026-12-12T12:00:00Z').getTime() }],
    ]));
    const conn = makeFakeConn({
      scheduled_services: () => [{ customer_id: 'c-reopen', created_at: '2026-12-10T12:00:00Z' }],
      estimates: () => [{ id: 'est-old', owner_customer_id: 'c-reopen', sent_at: '2026-12-09T12:00:00Z', handed_off_at: '2026-12-09T12:00:00Z' }],
    });
    const touched = await findTouchedLeadIds(conn, leads, { judgeLeadsFn });
    expect(touched.has('l-reopen')).toBe(false);
  });

  test('findTouchedLeadIds respects verified staff email replies and enforces customer-scoped ownership on shared phones', async () => {
    const leads = [
      { id: 'l-emailed', customer_id: 'c-emailed', phone: '9415550201', email: 'emailed@example.com', first_contact_at: '2026-12-10T12:00:00Z' },
      { id: 'l-shared-uncontacted', customer_id: 'c-shared-a', phone: '9415550202', first_contact_at: '2026-12-10T12:00:00Z' },
      { id: 'l-shared-quoted', customer_id: 'c-shared-b', phone: '9415550202', first_contact_at: '2026-12-10T12:00:00Z' },
    ];
    const judgeLeadsFn = jest.fn(async () => new Map([
      ['l-emailed', { evidenceType: 'staff_email', evidenceId: 'gmail-1', at: new Date('2026-12-10T15:00:00Z') }],
      ['l-shared-uncontacted', { skip: 'shared_phone' }],
      ['l-shared-quoted', { skip: 'shared_phone' }],
    ]));
    const conn = makeFakeConn({
      scheduled_services: () => [],
      estimates: () => [{ id: 'est-b', owner_customer_id: 'c-shared-b', sent_at: '2026-12-11T12:00:00Z', handed_off_at: '2026-12-11T12:00:00Z' }],
      'call_log as cl': () => [],
      'sms_log as os': () => [],
    });

    const touched = await findTouchedLeadIds(conn, leads, { judgeLeadsFn });
    expect(judgeLeadsFn).toHaveBeenCalledWith(conn, expect.any(Array), {
      humanOnlyCalls: true, allowPostReopenContact: true, inboundOnlyOrigins: true,
    });
    expect(touched.has('l-emailed')).toBe(true);
    expect(touched.has('l-shared-quoted')).toBe(true);
    expect(touched.has('l-shared-uncontacted')).toBe(false);
  });

  test('runUntouchedLeadsMorningBell keyset-paginates past 200 contacted rows to catch untouched row #201', async () => {
    const page1 = Array.from({ length: PAGE_SIZE }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      first_name: `Contacted${idx}`, last_name: 'Lead', phone: `941555${String(1000 + idx).slice(-4)}`,
      customer_id: `c-${idx}`, lead_type: 'form_submission', first_contact_channel: 'form',
      status: 'contacted', first_contact_at: '2026-12-09T12:00:00Z', cursor_at: '2026-12-09T12:00:00.000000+00',
    }));
    const page2 = [{
      id: '00000000-0000-4000-8000-000000009999', first_name: 'Overlooked', last_name: 'Lead',
      phone: '9415559999', customer_id: 'c-9999', lead_type: 'quote_wizard', first_contact_channel: 'website_quote',
      service_interest: 'Recurring Lawn Care', status: 'new', first_contact_at: '2026-12-10T12:00:00Z',
      cursor_at: '2026-12-10T12:00:00.000000+00',
    }];
    let leadPage = 0;
    const judgeLeadsFn = jest.fn(async (_c, batch) => new Map(batch.map((l) => [
      l.id,
      l.id === '00000000-0000-4000-8000-000000009999'
        ? { skip: 'no_contact' }
        : { evidenceType: 'staff_sms', evidenceId: 'sms-1', at: new Date('2026-12-10T00:00:00Z') },
    ])));
    const conn = makeFakeConn({
      leads: () => { leadPage += 1; return leadPage === 1 ? page1 : page2; },
      call_log: () => [],
      scheduled_services: () => [],
      estimates: () => [],
      notifications: () => [],
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-page-2', suppressed: false });

    const res = await runUntouchedLeadsMorningBell({ now: NOW, conn, calendar: { closed: new Set() }, judgeLeadsFn });
    expect(leadPage).toBe(2);
    expect(res).toEqual({ skipped: false, scanned: PAGE_SIZE + 1, count: 1, alerted: true });
    expect(raiseAdminAlert).toHaveBeenCalledWith(
      'alert',
      expect.objectContaining({ link: '/admin/leads?lead=00000000-0000-4000-8000-000000009999' }),
      expect.objectContaining({ metadata: { untouched_lead_ids: ['00000000-0000-4000-8000-000000009999'] } }),
    );
    expect(raiseAdminAlert.mock.calls[0][2].standingRefresh({}, { untouched_lead_ids: ['l-earlier'] })).toEqual({
      metadata: { tracked_untouched_lead_ids: ['l-earlier', '00000000-0000-4000-8000-000000009999'] },
    });
  });

  test('runUntouchedLeadsMorningBell raises dated bell and retires prior open morning bells', async () => {
    const updates = [];
    const judgeLeadsFn = jest.fn(async () => new Map([['l-1', { skip: 'no_contact' }]]));
    const conn = makeFakeConn({
      leads: () => [{
        id: 'l-1', first_name: 'Sam', last_name: 'Lawn', phone: '9415550102', customer_id: 'c-1',
        lead_type: 'quote_wizard', first_contact_channel: 'website_quote', service_interest: 'Recurring Lawn Care',
        status: 'new', first_contact_at: '2026-12-10T12:00:00Z', created_at: '2026-12-10T12:00:00Z',
      }],
      call_log: () => [],
      scheduled_services: () => [],
      estimates: () => [],
      notifications: (op, _state, patch) => { if (op === 'update') { updates.push(patch); return 1; } return []; },
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-morning-1', suppressed: false });

    const res = await runUntouchedLeadsMorningBell({ now: NOW, conn, calendar: { closed: new Set() }, judgeLeadsFn });
    expect(res).toEqual({ skipped: false, scanned: 1, count: 1, alerted: true });
    expect(raiseAdminAlert).toHaveBeenCalledWith(
      'alert',
      expect.objectContaining({ area: 'Leads', link: '/admin/leads?lead=l-1' }),
      expect.objectContaining({ dedupeKey: `${KEY_PREFIX}:2026-12-15`, bell: true, metadata: { untouched_lead_ids: ['l-1'] } }),
    );
    expect(updates).toHaveLength(1);
  });

  test('runUntouchedLeadsMorningBellIfDue enforces Mon–Sat 8:35–10:00 AM ET window and once-per-day idempotency', async () => {
    expect(isInMorningRunWindowET(new Date('2026-12-13T13:35:00Z'))).toBe(false); // Sunday
    expect(isInMorningRunWindowET(new Date('2026-12-15T13:30:00Z'))).toBe(false); // 8:30 AM ET
    expect(isInMorningRunWindowET(NOW)).toBe(true); // 8:35 AM ET
    const conn = makeFakeConn({ notifications: (op) => (op === 'first' ? { id: 'already-there' } : []) });
    const skipped = await runUntouchedLeadsMorningBellIfDue({ now: NOW, conn, calendar: { closed: new Set() } });
    expect(skipped).toEqual({ skipped: true, reason: 'already_ran_today', count: 0, alerted: false });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('settleUntouchedLeadsMorningBell closes open bells once all listed leads are contacted, including after 10 AM ET and after already_ran_today', async () => {
    const closedIds = [];
    const openBells = [
      { id: 'bell-done', metadata: { dedupeKey: `${KEY_PREFIX}:2026-12-15`, untouched_lead_ids: ['l-contacted'] } },
      { id: 'bell-still-open', metadata: { dedupeKey: `${KEY_PREFIX}:2026-12-14`, untouched_lead_ids: ['l-still'] } },
    ];
    const leadRows = [
      { id: 'l-contacted', first_name: 'Pat', last_name: 'Done', phone: '9415550101', customer_id: 'c-1', lead_type: 'voicemail', first_contact_channel: 'call', status: 'new', first_contact_at: '2026-12-13T18:00:00Z' },
      { id: 'l-still', first_name: 'Sam', last_name: 'Open', phone: '9415550102', customer_id: 'c-2', lead_type: 'quote_wizard', first_contact_channel: 'website_quote', status: 'new', first_contact_at: '2026-12-12T18:00:00Z' },
    ];
    const judgeLeadsFn = jest.fn(async () => new Map([
      ['l-contacted', { evidenceType: 'staff_sms', evidenceId: 'sms-1', at: new Date('2026-12-15T14:15:00Z') }],
      ['l-still', { skip: 'no_contact' }],
    ]));
    const conn = makeFakeConn({
      notifications: (op, state) => {
        if (op === 'select') return openBells;
        if (op === 'first') return { id: 'bell-done' };
        if (op === 'update') { closedIds.push(state.id); return 1; }
        return [];
      },
      leads: () => leadRows,
      call_log: () => [],
      scheduled_services: () => [],
      estimates: () => [],
    });

    const afternoon = new Date('2026-12-15T16:00:00Z'); // 11:00 AM ET (outside morning window)
    const afterRes = await runUntouchedLeadsMorningBellIfDue({ now: afternoon, conn, judgeLeadsFn });
    expect(afterRes).toEqual({ skipped: true, reason: 'outside_morning_window', count: 0, alerted: false });
    expect(closedIds).toEqual(['bell-done']);

    closedIds.length = 0;
    const directRes = await settleUntouchedLeadsMorningBell({ now: NOW, conn, judgeLeadsFn });
    expect(directRes).toEqual({ checked: 2, closed: 1 });
    expect(closedIds).toEqual(['bell-done']);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('settleUntouchedLeadsMorningBell quietly refreshes partially-worked morning bell and clarifies viewed website quote wording', async () => {
    const updates = [];
    const openBells = [{
      id: 'bell-partial',
      title: 'Leads — 2 leads waiting over 24h with no reply',
      body: 'No human reply, quote, or visit yet: Pat Sample (12d) and Taylor Example (13d)',
      detail: '- Pat Sample · call · waiting 12d\n- Taylor Example · website quote · waiting 13d',
      link: '/admin/leads',
      metadata: {
        dedupeKey: `${KEY_PREFIX}:2026-12-15`,
        untouched_lead_ids: ['l-called', 'l-viewed'],
        rungAt: '2026-12-15T13:35:00Z',
      },
    }];
    const leadRows = [
      { id: 'l-called', first_name: 'Pat', last_name: 'Sample', phone: '9415550191', customer_id: 'c-1', lead_type: 'inbound_call', first_contact_channel: 'call', status: 'contacted', first_contact_at: '2026-12-02T15:51:00Z' },
      { id: 'l-viewed', first_name: 'Taylor', last_name: 'Example', phone: '9415550192', customer_id: 'c-2', lead_type: 'quote_wizard', first_contact_channel: 'website_quote', status: 'estimate_viewed', service_interest: 'Quarterly Pest Control', first_contact_at: '2026-12-01T21:23:00Z' },
    ];
    const judgeLeadsFn = jest.fn(async () => new Map([
      ['l-called', { evidenceType: 'live_conversation', evidenceId: 'call-1', at: new Date('2026-12-02T16:22:00Z') }],
      ['l-viewed', { skip: 'no_contact_evidence' }],
    ]));
    const conn = makeFakeConn({
      notifications: (op, state, patch) => {
        if (op === 'select') return openBells;
        if (op === 'update') { updates.push(patch); return 1; }
        return [];
      },
      leads: () => leadRows,
      call_log: () => [],
      scheduled_services: () => [],
      estimates: () => [],
    });

    const res = await settleUntouchedLeadsMorningBell({ now: NOW, conn, judgeLeadsFn });
    expect(res).toEqual({ checked: 1, closed: 0, refreshed: 1 });
    expect(updates).toHaveLength(1);
    expect(updates[0].title).toBe('Leads — Follow up with Taylor Example');
    expect(updates[0].body).toContain('viewed a website quote; waited ');
    expect(updates[0].detail).toContain('website quote (viewed, no follow-up)');
    expect(updates[0].read_at).toBeUndefined();
    expect(updates[0].done_at).toBeUndefined();
    expect(updates[0].created_at).toBeUndefined();
    expect(updates[0].metadata.sql).toContain("COALESCE(metadata, '{}'::jsonb) || ?::jsonb");
    const metaPatch = JSON.parse(updates[0].metadata.binds[0]);
    expect(metaPatch).toEqual({
      tracked_untouched_lead_ids: ['l-called', 'l-viewed'],
      untouched_lead_ids: ['l-viewed'],
    });
    const mergedMeta = { ...openBells[0].metadata, ...metaPatch };

    // If staff reopen l-called on a later sweep, tracked_untouched_lead_ids rediscovers it and mixed lists use neutral staff-follow-up copy.
    const reopenUpdates = [];
    const reopenConn = makeFakeConn({
      notifications: (op, _state, patch) => {
        if (op === 'select') return [{ ...openBells[0], ...updates[0], metadata: mergedMeta }];
        if (op === 'update') { reopenUpdates.push(patch); return 1; }
        return [];
      },
      leads: () => [
        { ...leadRows[0], status: 'new' },
        { ...leadRows[1], first_name: 'deadbeef012345', last_name: '' },
      ],
      call_log: () => [],
      scheduled_services: () => [],
      estimates: () => [],
    });
    const reopenJudge = jest.fn(async () => new Map([
      ['l-called', { skip: 'reopened_by_person' }],
      ['l-viewed', { skip: 'no_contact_evidence' }],
    ]));
    const reopenRes = await settleUntouchedLeadsMorningBell({ now: NOW, conn: reopenConn, judgeLeadsFn: reopenJudge });
    expect(reopenRes).toEqual({ checked: 1, closed: 0, refreshed: 1 });
    expect(reopenUpdates[0].body).toMatch(/^No staff follow-up yet:/);
    expect(reopenUpdates[0].body).toContain('Unnamed lead');
    expect(JSON.parse(reopenUpdates[0].metadata.binds[0]).untouched_lead_ids).toEqual(['l-called', 'l-viewed']);
  });

  test('shared-customer callback fallback counts outbound callbacks carrying origin_lead_id while still excluding inbound origin calls and matching CallSid', async () => {
    const leadA = { id: 'l-shared-1', customer_id: 'cust-shared', first_contact_at: '2026-12-13T15:00:00Z', twilio_call_sid: 'CA-origin' };
    const judgeLeadsFn = jest.fn(async () => new Map([['l-shared-1', { skip: 'shared_phone' }]]));
    const makeConnWithCalls = (calls) => makeFakeConn({
      'call_log as cl': () => calls,
      'sms_log as os': () => [],
      'emails as er': () => [],
      estimates: () => [],
      scheduled_services: () => [],
    });

    const touchedOutbound = await findTouchedLeadIds(makeConnWithCalls([
      { customer_id: 'cust-shared', direction: 'outbound', twilio_call_sid: 'CA-cb', at: '2026-12-13T16:00:00Z', origin_lead_id: 'l-shared-1', relay_lead_id: null },
    ]), [leadA], { judgeLeadsFn });
    expect(touchedOutbound.has('l-shared-1')).toBe(true);

    const touchedInbound = await findTouchedLeadIds(makeConnWithCalls([
      { customer_id: 'cust-shared', direction: 'inbound', twilio_call_sid: 'CA-in', at: '2026-12-13T16:00:00Z', origin_lead_id: 'l-shared-1', relay_lead_id: null },
    ]), [leadA], { judgeLeadsFn });
    expect(touchedInbound.has('l-shared-1')).toBe(false);

    const touchedOwnSid = await findTouchedLeadIds(makeConnWithCalls([
      { customer_id: 'cust-shared', direction: 'outbound', twilio_call_sid: 'CA-origin', at: '2026-12-13T16:00:00Z', origin_lead_id: null, relay_lead_id: null },
    ]), [leadA], { judgeLeadsFn });
    expect(touchedOwnSid.has('l-shared-1')).toBe(false);
  });
});
