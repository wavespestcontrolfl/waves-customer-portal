'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const http = require('http');
const express = require('express');

const {
  isConfirmedDeadAirVoicemail,
  classifyVoicemail,
  buildHourlyBreakdown,
  listVoicemailDesk,
} = require('../services/voicemail-desk');

describe('voicemail-desk ($0 deterministic voicemail classifier & ranked desk)', () => {
  test('classifyVoicemail separates spam, vendor, customer, and lead cleanly', () => {
    expect(classifyVoicemail({ disposition: 'spam', transcription: 'Hi' })).toBe('spam');
    expect(classifyVoicemail({ disposition: 'spam_discarded', transcription: 'Please call me back' })).toBe('spam');
    expect(classifyVoicemail({ ai_extraction: { is_spam: true }, transcription: 'Hi' })).toBe('spam');
    expect(classifyVoicemail({ ai_extraction_enriched: { spam_verdict: { verdict: 'spam' } }, transcription: 'Hi' })).toBe('spam');
    expect(classifyVoicemail({ transcription: 'Hello we offer SEO services for Google listing' })).toBe('spam');
    expect(classifyVoicemail({ transcription: 'SiteOne Landscape Supply calling about your delivery driver' })).toBe('vendor');
    expect(classifyVoicemail({ disposition: 'vendor_logged', transcription: 'Following up on order status' })).toBe('vendor');
    expect(classifyVoicemail({ customer_id: 'cust-1', customer_pipeline_stage: 'active_customer', transcription: 'Need to move Friday spray' })).toBe('customer');
    expect(classifyVoicemail({ customer_id: 'cust-lead-1', customer_pipeline_stage: 'new_lead', transcription: 'Called about pest quote' })).toBe('lead');
    expect(classifyVoicemail({ customer_id: null, transcription: 'Hi looking for ant control price in Bradenton' })).toBe('lead');
  });

  test('listVoicemailDesk ranks unworked leads first and computes 24h ET breakdown', async () => {
    const calls = [
      {
        id: 'call-spam',
        customer_id: null,
        from_phone: '+19415550101',
        created_at: '2026-12-01T15:00:00Z', // 10 AM EST
        duration_seconds: 12,
        transcription: 'Google listing SEO upgrade call back',
        classification: 'spam',
      },
      {
        id: 'call-cust',
        customer_id: 'cust-1',
        customer_pipeline_stage: 'active_customer',
        from_phone: '+19415550102',
        created_at: '2026-12-01T18:00:00Z', // 1 PM EST
        duration_seconds: 25,
        transcription: 'Checking when my tech comes',
        ai_extraction_enriched: { service_request: { primary_service_category: 'mosquito' } },
        customer_first_name: 'Pat',
        customer_last_name: 'Test',
      },
      {
        id: 'call-new-lead-profile',
        customer_id: 'cust-lead-2',
        customer_pipeline_stage: 'new_lead',
        from_phone: '+19415550104',
        created_at: '2026-12-01T14:30:00Z',
        duration_seconds: 19,
        transcription: 'Want quote for ants',
        ai_extraction: { requested_service: 'Ant Control' },
      },
      {
        id: 'call-lead',
        customer_id: null,
        from_phone: '+19415550103',
        twilio_call_sid: 'CA_LEAD_1',
        created_at: '2026-12-01T14:00:00Z', // 9 AM EST
        duration_seconds: 34,
        transcription: 'Need quarterly pest quote for ants',
      },
    ];

    const leads = [
      {
        id: 'lead-old-lost',
        twilio_call_sid: null,
        customer_id: 'cust-lead-2',
        status: 'lost',
        converted_at: null,
        service_interest: 'Old Termite Inquiry',
        estimate_id: null,
      },
      {
        id: 'lead-1',
        twilio_call_sid: 'CA_LEAD_1',
        customer_id: null,
        status: 'new',
        service_interest: 'General pest control',
        estimate_id: 'est-draft-1',
      },
    ];

    const estimates = [
      {
        id: 'est-draft-1',
        customer_id: null,
        status: 'draft',
        sent_at: null,
        annual_total: 468,
        estimate_data: { estimatorEngine: { callLogId: 'call-lead' } },
      },
    ];

    let estQueryChain = null;
    const conn = jest.fn((table) => {
      const t = String(table);
      const chain = {
        leftJoin: jest.fn(() => chain),
        where: jest.fn((arg) => {
          if (typeof arg === 'function') arg(chain);
          return chain;
        }),
        whereIn: jest.fn(() => chain),
        whereNotIn: jest.fn(() => chain),
        orWhere: jest.fn((arg) => {
          if (typeof arg === 'function') arg(chain);
          return chain;
        }),
        orWhereIn: jest.fn(() => chain),
        orWhereRaw: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        whereNotNull: jest.fn(() => chain),
        orWhereNotNull: jest.fn(() => chain),
        whereRaw: jest.fn(() => chain),
        orderBy: jest.fn(() => chain),
        limit: jest.fn(() => chain),
        select: jest.fn(async () => {
          if (t.startsWith('call_log')) return calls;
          if (t.startsWith('leads')) return leads;
          if (t.startsWith('estimates')) return estimates;
          return [];
        }),
      };
      if (t.startsWith('estimates')) estQueryChain = chain;
      return chain;
    });

    const desk = await listVoicemailDesk({ days: 30, conn });
    expect(desk.summary).toMatchObject({
      total: 4,
      lead: 2,
      customer: 1,
      vendor: 0,
      spam: 1,
      unworked_leads: 2,
      with_draft_quote: 1,
    });
    expect(estQueryChain.whereRaw).toHaveBeenCalledWith("LOWER(COALESCE(status, '')) = 'draft'");
    expect(estQueryChain.whereNull).toHaveBeenCalledWith('sent_at');
    expect(estQueryChain.orWhereRaw).toHaveBeenCalledWith(
      "estimate_data->'estimatorEngine'->>'callLogId' = ANY(?::text[])",
      [expect.arrayContaining(['call-lead'])],
    );
    expect(desk.items[0]).toMatchObject({
      id: 'call-lead',
      category: 'lead',
      draft_estimate_id: 'est-draft-1',
      actions: {
        call_tel: 'tel:+19415550103',
        open_draft_url: '/admin/estimates?estimateId=est-draft-1',
        open_call_url: '/admin/communications#tab=calls&call=call-lead',
      },
    });
    expect(desk.items[1].category).toBe('lead');
    expect(desk.items[1].lead_id).toBeNull();
    expect(desk.items[1].service_interest).toBe('Ant Control');
    expect(desk.items[2].category).toBe('customer');
    expect(desk.items[2].service_interest).toBe('mosquito');
    expect(desk.items[3].category).toBe('spam');
    expect(desk.byHourET[9]).toMatchObject({ hour_et: 9, total: 2, lead: 2 });
    expect(desk.byHourET[10]).toMatchObject({ hour_et: 10, total: 1, spam: 1 });
    expect(desk.byHourET[13]).toMatchObject({ hour_et: 13, total: 1, customer: 1 });
  });

  test('buildHourlyBreakdown always returns 24 ET hour buckets', () => {
    const buckets = buildHourlyBreakdown([{ hour_et: 8, category: 'lead' }]);
    expect(buckets).toHaveLength(24);
    expect(buckets[8]).toMatchObject({ hour_et: 8, total: 1, lead: 1 });
  });

  test('listVoicemailDesk ranks older unworked leads above newer spam beyond safeLimit', async () => {
    const calls = [
      { id: 'spam-1', created_at: '2026-12-01T20:00:00Z', transcription: 'Google listing SEO offer' },
      { id: 'spam-2', created_at: '2026-12-01T19:00:00Z', transcription: 'Merchant processing robocall' },
      { id: 'spam-3', created_at: '2026-12-01T18:00:00Z', transcription: 'Extended warranty offer' },
      { id: 'old-lead', created_at: '2026-12-01T12:00:00Z', from_phone: '+19415550199', transcription: 'Need pest control quote for ants' },
    ];
    let callLimitUsed = null;
    const conn = jest.fn((table) => {
      const t = String(table);
      const chain = {
        leftJoin: jest.fn(() => chain),
        where: jest.fn((arg) => {
          if (typeof arg === 'function') arg(chain);
          return chain;
        }),
        whereIn: jest.fn(() => chain),
        whereNotIn: jest.fn(() => chain),
        orWhere: jest.fn((arg) => {
          if (typeof arg === 'function') arg(chain);
          return chain;
        }),
        orWhereIn: jest.fn(() => chain),
        orWhereRaw: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        whereNotNull: jest.fn(() => chain),
        orWhereNotNull: jest.fn(() => chain),
        whereRaw: jest.fn(() => chain),
        orderBy: jest.fn(() => chain),
        limit: jest.fn((n) => {
          if (t.startsWith('call_log')) callLimitUsed = n;
          return chain;
        }),
        select: jest.fn(async () => (t.startsWith('call_log') ? calls : [])),
      };
      return chain;
    });

    const desk = await listVoicemailDesk({ days: 30, limit: 2, conn });
    expect(callLimitUsed).toBe(2000);
    expect(desk.summary).toMatchObject({ total: 4, lead: 1, spam: 3, unworked_leads: 1 });
    expect(desk.items).toHaveLength(2);
    expect(desk.items[0].id).toBe('old-lead');
    expect(desk.items[0].category).toBe('lead');
  });

  test('excludes confirmed dead-air voicemails and demotes calls whose lead was already handled', async () => {
    const nowMs = Date.parse('2026-12-01T18:00:00Z');
    expect(isConfirmedDeadAirVoicemail({ customer_id: null, transcription: '[VOICEMAIL]' }, nowMs)).toBe(true);
    expect(isConfirmedDeadAirVoicemail({ customer_id: null, transcription: '[NO SPEECH]' }, nowMs)).toBe(true);
    expect(isConfirmedDeadAirVoicemail({ customer_id: null, transcription: '[Recording had no usable speech; rejected]' }, nowMs)).toBe(true);
    expect(isConfirmedDeadAirVoicemail({ customer_id: null, recording_sid: 'RE1', transcription_status: 'rejected', transcription: '' }, nowMs)).toBe(true);
    expect(isConfirmedDeadAirVoicemail({ customer_id: null, created_at: '2026-12-01T17:30:00Z', transcription: '' }, nowMs)).toBe(true);
    expect(isConfirmedDeadAirVoicemail({ customer_id: null, recording_sid: 'RE2', transcription_status: 'pending', transcription: null }, nowMs)).toBe(false);
    expect(isConfirmedDeadAirVoicemail({ customer_id: 'cust-1', transcription: '[VOICEMAIL]' }, nowMs)).toBe(false);

    const calls = [
      { id: 'dead-air', customer_id: null, created_at: '2026-12-01T17:50:00Z', transcription: '[VOICEMAIL]' },
      { id: 'pending-rec', customer_id: null, created_at: '2026-12-01T17:45:00Z', recording_sid: 'RE-WAIT', transcription_status: 'pending', transcription: null },
      { id: 'handled-vm', customer_id: null, twilio_call_sid: 'CA_DONE', created_at: '2026-12-01T17:40:00Z', transcription: 'Wanted a pest quote' },
    ];
    const leads = [
      { id: 'lead-done', twilio_call_sid: 'CA_DONE', customer_id: null, status: 'handled', converted_at: null, service_interest: 'Ants', estimate_id: 'est-1' },
    ];
    const conn = jest.fn((table) => {
      const t = String(table);
      const chain = {
        leftJoin: jest.fn(() => chain),
        where: jest.fn((arg) => {
          if (typeof arg === 'function') arg(chain);
          return chain;
        }),
        whereIn: jest.fn(() => chain),
        whereNotIn: jest.fn(() => chain),
        orWhere: jest.fn((arg) => {
          if (typeof arg === 'function') arg(chain);
          return chain;
        }),
        orWhereIn: jest.fn(() => chain),
        orWhereRaw: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        whereRaw: jest.fn(() => chain),
        orderBy: jest.fn(() => chain),
        limit: jest.fn(() => chain),
        select: jest.fn(async () => {
          if (t.startsWith('call_log')) return calls;
          if (t.startsWith('leads')) return leads;
          return [];
        }),
      };
      return chain;
    });

    const desk = await listVoicemailDesk({ days: 30, conn });
    expect(desk.summary).toMatchObject({ total: 2, lead: 2, unworked_leads: 1, with_draft_quote: 0 });
    expect(desk.items.map((i) => i.id)).toEqual(['pending-rec', 'handled-vm']);
    expect(desk.items[1]).toMatchObject({
      id: 'handled-vm',
      lead_id: null,
      lead_status: 'handled',
      draft_estimate_id: null,
    });
  });

  test('GET /voicemail-desk route requires admin role', async () => {
    jest.resetModules();
    let role = 'technician';
    jest.doMock('../middleware/admin-auth', () => ({
      adminAuthenticate: (req, _res, next) => { req.techRole = role; next(); },
      requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'forbidden' })),
      requireTechOrAdmin: (_req, _res, next) => next(),
    }));
    jest.doMock('../services/voicemail-desk', () => ({
      listVoicemailDesk: jest.fn(async () => ({ summary: { total: 0 }, byHourET: [], items: [] })),
    }));
    const router = require('../routes/admin-call-recordings');
    const app = express();
    app.use('/api/admin/call-recordings', router);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const denied = await fetch(`http://127.0.0.1:${port}/api/admin/call-recordings/voicemail-desk`);
      expect(denied.status).toBe(403);

      role = 'admin';
      const ok = await fetch(`http://127.0.0.1:${port}/api/admin/call-recordings/voicemail-desk`);
      expect(ok.status).toBe(200);
      const body = await ok.json();
      expect(body.summary.total).toBe(0);
    } finally {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 15000);
});
