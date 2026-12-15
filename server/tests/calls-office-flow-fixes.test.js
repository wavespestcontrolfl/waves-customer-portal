'use strict';

const mockEstimates = new Map();
let mockCallLocation = null;
let mockCallError = false;
const mockSendEstimateFromBar = jest.fn();
const mockCallButtonRun = jest.fn(async () => ({ ok: true, keepOpen: true, message: 'Calling your phone now.' }));
const mockTriggerNotification = jest.fn(async () => ({ bellWritten: true, push: { sent: 1 } }));

function makeQuery(table) {
  let idFilter = null;
  let idsFilter = null;
  const q = {
    where(arg) {
      if (arg && typeof arg === 'object' && arg.id) idFilter = String(arg.id).toLowerCase();
      return q;
    },
    whereIn(col, vals) {
      if (col === 'id') idsFilter = vals.map((v) => String(v).toLowerCase());
      return q;
    },
    whereRaw() { return q; },
    whereNull() { return q; },
    orderBy() { return q; },
    select() {
      if (table === 'estimates') {
        const list = idsFilter
          ? idsFilter.map((id) => mockEstimates.get(id)).filter(Boolean)
          : [...mockEstimates.values()];
        return Promise.resolve(list);
      }
      return Promise.resolve([]);
    },
    first() {
      if (table === 'estimates') return Promise.resolve(mockEstimates.get(idFilter) || null);
      if (table === 'call_log') {
        if (mockCallError) return Promise.reject(new Error('db_down'));
        return Promise.resolve(mockCallLocation ? { location: mockCallLocation } : null);
      }
      return Promise.resolve(null);
    },
  };
  return q;
}

const mockDb = jest.fn((table) => makeQuery(table));
mockDb.raw = jest.fn((sql) => sql);

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../routes/admin-estimates', () => ({ sendEstimateFromBar: (...args) => mockSendEstimateFromBar(...args) }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: (...args) => mockTriggerNotification(...args) }));
jest.mock('../services/admin-alert-names', () => ({ nameOnFileForPhone: jest.fn(async () => 'April Acosta') }));
jest.mock('../services/alert-call-button', () => {
  const actual = jest.requireActual('../services/alert-call-button');
  return {
    ...actual,
    buttonHandler: {
      ...actual.buttonHandler,
      run: (...args) => mockCallButtonRun(...args),
    },
  };
});

const { buttonViolations } = require('../services/admin-alert-compose');
const { _private: { KINDS } } = require('../services/admin-alert-buttons');
const draftSendBtn = require('../services/estimate-draft-send-button');
const draftReminder = require('../services/draft-review-reminder');
const delivery = require('../services/sms-reply-alert-delivery');
const { _private: { buildSystemPrompt } } = require('../services/estimator-engine/intent-composer');
const numbers = require('../config/twilio-numbers');

const EST_ID = '224a2805-e68f-4200-a2a5-0c2af7a5daea';
const ROW_ID = 'a3414844-50a7-48f8-a6a2-239f996a973c';
const CALL_SID = 'CA11111111111111111111111111111111';

const validDraft = () => ({
  id: EST_ID,
  status: 'draft',
  sent_at: null,
  archived_at: null,
  accepted_at: null,
  declined_at: null,
  monthly_total: '34.00',
  annual_total: '408.00',
  onetime_total: '0.00',
  customer_phone: '+19413922338',
  customer_email: 'mel@example.com',
  estimate_data: { estimatorEngine: { lane: 'yellow' } },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockEstimates.clear();
  mockCallLocation = null;
  mockCallError = false;
});

describe('PR A: Held call draft Approve & send button', () => {
  test('registers estimate_draft_send in KINDS and passes buttonViolations with Call preserved', () => {
    expect(typeof KINDS.estimate_draft_send).toBe('function');
    expect(KINDS.estimate_draft_send().live()).toBe(true);

    const buttons = draftSendBtn.draftSendButtons({
      estimateId: EST_ID,
      callSid: CALL_SID,
      includeCall: true,
    });
    expect(buttonViolations(buttons)).toEqual([]);
    expect(buttons.kind).toBe('estimate_draft_send');
    expect(buttons.items.map((i) => i.id)).toEqual(['approve_send', 'call']);
    expect(buttons.items[0].args).toEqual({ estimateId: EST_ID });
  });

  test('visibleItems serves approve_send only for sendable unsent drafts and hides it once sent or quarantined', async () => {
    const buttons = draftSendBtn.draftSendButtons({ estimateId: EST_ID, callSid: CALL_SID, includeCall: true });
    mockEstimates.set(EST_ID, validDraft());
    let visible = await draftSendBtn.buttonHandler.visibleItems([{ id: ROW_ID, metadata: { buttons } }]);
    expect(visible.get(ROW_ID)).toEqual(['approve_send', 'call']);

    mockEstimates.set(EST_ID, { ...validDraft(), sent_at: new Date(), status: 'sent' });
    visible = await draftSendBtn.buttonHandler.visibleItems([{ id: ROW_ID, metadata: { buttons } }]);
    expect(visible.get(ROW_ID)).toEqual(['call']);

    mockEstimates.set(EST_ID, { ...validDraft(), estimate_data: { estimatorEngine: { quarantined_at: '2026-12-14T00:00:00Z' } } });
    visible = await draftSendBtn.buttonHandler.visibleItems([{ id: ROW_ID, metadata: { buttons } }]);
    expect(visible.get(ROW_ID)).toEqual(['call']);
  });

  test('approve_send calls canonical sendEstimateFromBar with idempotencyKey and closes on sent:true', async () => {
    mockEstimates.set(EST_ID, validDraft());
    mockSendEstimateFromBar.mockResolvedValueOnce({ status: 200, json: { success: true, sent: true } });

    const out = await draftSendBtn.buttonHandler.run({
      row: { id: ROW_ID },
      item: { id: 'approve_send', args: { estimateId: EST_ID } },
      technicianId: 'admin-1',
    });
    expect(out).toEqual({
      ok: true,
      message: 'Estimate approved and sent.',
      resolution: 'Approved and sent estimate',
    });
    expect(mockSendEstimateFromBar).toHaveBeenCalledWith({
      estimateId: EST_ID,
      body: {
        sendMethod: 'both',
        acknowledgeEngineReview: true,
        idempotencyKey: `bell-approve-${ROW_ID}`,
      },
    });
  });

  test('approve_send refuses when sendEstimateFromBar returns sent:false and closes gracefully if already sent', async () => {
    mockEstimates.set(EST_ID, { ...validDraft(), customer_email: null });
    mockSendEstimateFromBar.mockResolvedValueOnce({ status: 200, json: { success: false, sent: false, error: 'Provider failed' } });
    const fail = await draftSendBtn.buttonHandler.run({
      row: { id: ROW_ID },
      item: { id: 'approve_send', args: { estimateId: EST_ID } },
    });
    expect(fail.ok).toBe(false);
    expect(fail.message).toBe('Provider failed');
    expect(mockSendEstimateFromBar).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.objectContaining({ sendMethod: 'sms' }),
    }));

    mockEstimates.set(EST_ID, { ...validDraft(), status: 'sent', sent_at: new Date() });
    const already = await draftSendBtn.buttonHandler.run({
      row: { id: ROW_ID },
      item: { id: 'approve_send', args: { estimateId: EST_ID } },
    });
    expect(already).toMatchObject({ ok: false, code: 'already_handled', close: 'Estimate already sent' });
  });

  test('call item delegates to alert-call-button handler', async () => {
    const out = await draftSendBtn.buttonHandler.run({
      row: { id: ROW_ID },
      item: { id: 'call', args: { callSid: CALL_SID } },
      technicianId: 'admin-1',
    });
    expect(out.ok).toBe(true);
    expect(mockCallButtonRun).toHaveBeenCalledTimes(1);
  });
});

describe('PR A: Held draft 30-min reminder', () => {
  test('only flags estimator_engine draft bells past 30 business minutes inside Mon-Sat 8-6 ET', async () => {
    const now = new Date('2026-12-14T15:35:00Z'); // Mon 10:35 AM ET
    const oldEnough = { id: ROW_ID, created_at: new Date('2026-12-14T15:00:00Z'), metadata: { estimator_engine: true, estimateId: EST_ID } };
    const tooFresh = { id: 'b3414844-50a7-48f8-a6a2-239f996a973c', created_at: new Date('2026-12-14T15:20:00Z'), metadata: { estimator_engine: true, estimateId: EST_ID } };
    const due = draftReminder._private.dueItems([oldEnough, tooFresh], now);
    expect(due.map((i) => i.row.id)).toEqual([ROW_ID]);

    mockEstimates.set(EST_ID, validDraft());
    expect(await draftReminder._private.stillWaiting(due)).toHaveLength(1);

    mockEstimates.set(EST_ID, { ...validDraft(), status: 'sent', sent_at: new Date() });
    expect(await draftReminder._private.stillWaiting(due)).toHaveLength(0);
  });

  test('skips outside Mon-Sat 8 AM - 6 PM ET', async () => {
    const sun = await draftReminder.runDraftReviewReminder({ now: new Date('2026-12-13T15:00:00Z') });
    expect(sun).toEqual({ skipped: true, reason: 'quiet_hours' });
    const evening = await draftReminder.runDraftReviewReminder({ now: new Date('2026-12-15T00:00:00Z') });
    expect(evening).toEqual({ skipped: true, reason: 'quiet_hours' });
  });
});

describe('PR A: Wrong-office Admin Bell label fix for +19413187612 replies', () => {
  const bradenton = { ...numbers.locations.bradenton, type: 'location' };

  test('attributes +19413187612 reply to the line the caller actually dialed within 30 days', async () => {
    mockCallLocation = 'GBP — Sarasota';
    const ok = await delivery.ringUnknownOfficeText({
      From: '+17572703957',
      To: '+19413187612',
      MessageSid: 'SM06667bffebd50a6609635f56bfe97b00',
      message: '7125 fruitville rd',
      numberConfig: bradenton,
      customer: null,
    });
    expect(ok).toBe(true);
    expect(mockTriggerNotification).toHaveBeenCalledWith(
      'new_lead',
      expect.objectContaining({ source: 'the GBP — Sarasota line' }),
      expect.any(Object),
    );
  });

  test('falls back to Bradenton office label when no prior non-7612 call exists or DB lookup fails', async () => {
    mockCallError = true;
    const ok = await delivery.ringUnknownOfficeText({
      From: '+19415551234',
      To: '+19413187612',
      MessageSid: 'SM06667bffebd50a6609635f56bfe97b01',
      message: 'Need a quote',
      numberConfig: bradenton,
      customer: null,
    });
    expect(ok).toBe(true);
    expect(mockTriggerNotification).toHaveBeenCalledWith(
      'new_lead',
      expect.objectContaining({ source: 'the Lakewood Ranch GBP — Bradenton office (Pest) line' }),
      expect.any(Object),
    );
  });
});

describe('PR A: April A. quote + assessment composer rule', () => {
  test('intent composer system prompt keeps quote + assessment requests as drafts', () => {
    expect(buildSystemPrompt()).toContain('Do NOT skip when a caller explicitly asks for a pest or lawn quote while also mentioning "assess my situation"');
  });
});
