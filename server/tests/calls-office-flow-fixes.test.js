'use strict';

// Set before feature-gates loads so callCommitments is active in this suite.
process.env.GATE_CALL_COMMITMENTS = 'true';

const mockEstimates = new Map();
const mockLeads = new Map();
let mockSentCustomerEstimates = [];
let mockCommitments = [];
let mockCallLogs = [];
let mockPriorOutboundSms = { id: 'sms-out-1', created_at: '2026-12-14T15:05:00Z' };
let mockLatestCall = null;
let mockCallError = false;
const mockSmsWhereCalls = [];
const mockNotificationUpdates = [];
const mockSendEstimateFromBar = jest.fn();
const mockEstimateSendPreviewForBar = jest.fn();
const mockCallButtonRun = jest.fn(async () => ({ ok: true, keepOpen: true, message: 'Calling your phone now.' }));
const mockTriggerNotification = jest.fn(async () => ({ bellWritten: true, push: { sent: 1 } }));

function makeQuery(table) {
  let idFilter = null;
  let idsFilter = null;
  let custIdsFilter = null;
  const q = {
    where(arg, op, val) {
      if (typeof arg === 'function') { arg.call(q, q); return q; }
      if (arg && typeof arg === 'object' && arg.id) idFilter = String(arg.id).toLowerCase();
      if ((table === 'sms_log' || table === 'call_log') && typeof arg === 'string' && op) {
        mockSmsWhereCalls.push({ table, col: arg, op, val });
      }
      return q;
    },
    orWhere(arg) {
      if (typeof arg === 'function') arg.call(q, q);
      return q;
    },
    whereIn(col, vals) {
      if (col === 'id') idsFilter = vals.map((v) => String(v).toLowerCase());
      if (col === 'customer_id') custIdsFilter = vals.map((v) => String(v).toLowerCase());
      return q;
    },
    whereNotIn() { return q; },
    whereNotNull() { return q; },
    orWhereNotNull() { return q; },
    whereRaw(_sql, binds) {
      if (table === 'estimates' && Array.isArray(binds) && binds.length === 5 && binds.every((b) => b === binds[0])) {
        custIdsFilter = custIdsFilter || [];
        custIdsFilter.push(String(binds[0]).toLowerCase());
      }
      return q;
    },
    orWhereRaw() { return q; },
    whereNull() { return q; },
    modify(fn) { fn(q); return q; },
    orderBy() { return q; },
    update(patch) {
      if (table === 'notifications') mockNotificationUpdates.push({ id: idFilter, patch });
      return Promise.resolve(1);
    },
    select() {
      if (table === 'estimates') {
        if (custIdsFilter) {
          return Promise.resolve(mockSentCustomerEstimates.filter((r) => custIdsFilter.includes(String(r.owner_customer_id || r.customer_id || '').toLowerCase())));
        }
        const list = idsFilter
          ? idsFilter.map((id) => mockEstimates.get(id)).filter(Boolean)
          : [...mockEstimates.values()];
        return Promise.resolve(list);
      }
      if (table === 'leads') {
        const list = idsFilter
          ? idsFilter.map((id) => mockLeads.get(id)).filter(Boolean)
          : [...mockLeads.values()];
        return Promise.resolve(list);
      }
      if (table.startsWith('call_commitments')) return Promise.resolve(mockCommitments);
      if (table === 'call_log') return Promise.resolve(mockCallLogs);
      return Promise.resolve([]);
    },
    first() {
      if (table === 'estimates') return Promise.resolve(mockEstimates.get(idFilter) || null);
      if (table === 'sms_log') {
        if (mockCallError) return Promise.reject(new Error('db_down'));
        return Promise.resolve(mockPriorOutboundSms);
      }
      if (table === 'call_log') {
        if (mockCallError) return Promise.reject(new Error('db_down'));
        return Promise.resolve(mockLatestCall);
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
jest.mock('../routes/admin-estimates', () => ({
  sendEstimateFromBar: (...args) => mockSendEstimateFromBar(...args),
  estimateSendPreviewForBar: (...args) => mockEstimateSendPreviewForBar(...args),
}));
const mockMarkAdminDone = jest.fn(async () => 1);
jest.mock('../services/notification-service', () => ({
  markAdminDone: (...args) => mockMarkAdminDone(...args),
  _private: { NOTIFICATION_VERSION_SQL: 'version_sql' },
}));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: (...args) => mockTriggerNotification(...args) }));
jest.mock('../services/admin-alert-names', () => ({ nameOnFileForPhone: jest.fn(async () => 'Pat Sample') }));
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
const { estimateEditVersion } = require('../services/admin-estimate-persistence');
const draftSendBtn = require('../services/estimate-draft-send-button');
const draftReminder = require('../services/draft-review-reminder');
const delivery = require('../services/sms-reply-alert-delivery');
const { _private: { buildSystemPrompt } } = require('../services/estimator-engine/intent-composer');
const numbers = require('../config/twilio-numbers');

const EST_ID = '00000000-0000-4000-8000-0000000000a1';
const ROW_ID = '00000000-0000-4000-8000-0000000000b1';
const CALL_LOG_ID = '00000000-0000-4000-8000-0000000000c1';
const CALL_SID = 'CA00000000000000000000000000000001';
const MSG_VER = 'b'.repeat(64);

const validGreenDraft = (overrides = {}) => ({
  id: EST_ID,
  status: 'draft',
  sent_at: null,
  archived_at: null,
  accepted_at: null,
  declined_at: null,
  monthly_total: '34.00',
  annual_total: '408.00',
  onetime_total: '0.00',
  customer_phone: '+19415550101',
  customer_email: 'pat@example.test',
  estimate_data: { estimatorEngine: { lane: 'green', callLogId: CALL_LOG_ID } },
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockEstimates.clear();
  mockCommitments = [];
  mockCallLogs = [{
    id: CALL_LOG_ID,
    processing_token: null,
    processing_generation: 2,
    processed_at: new Date('2026-12-14T14:00:00Z'),
    call_outcome: 'answered',
    metadata: { commitments_recorded_at: '2026-12-14T14:00:05Z', commitments_recorded_generation: 2 },
  }];
  mockNotificationUpdates.length = 0;
  mockSmsWhereCalls.length = 0;
  mockPriorOutboundSms = { id: 'sms-out-1', created_at: '2026-12-14T15:05:00Z' };
  mockLatestCall = null;
  mockCallError = false;
});

describe('PR A: Held green call draft Approve & send button', () => {
  test('registers estimate_draft_send, pins green drafts with strict preview version parity, and rejects yellow drafts', async () => {
    expect(typeof KINDS.estimate_draft_send).toBe('function');
    expect(KINDS.estimate_draft_send().live()).toBe(true);

    const est = validGreenDraft();
    const editVer = estimateEditVersion(est);
    mockEstimates.set(EST_ID, est);
    mockEstimateSendPreviewForBar.mockResolvedValueOnce({
      status: 200,
      json: { editVersion: editVer, messageVersion: MSG_VER, messages: { sms: 'ok', email: { subject: 's' } } },
    });

    const field = await draftSendBtn.buildDraftSendButtonField({
      estimateId: EST_ID, lane: 'green', callSid: CALL_SID, includeCall: true,
    });
    expect(field.buttons).toBeTruthy();
    expect(buttonViolations(field.buttons)).toEqual([]);
    expect(field.buttons.items.map((i) => i.id)).toEqual(['approve_send', 'call']);
    expect(field.buttons.items[0].prompt).toContain('***0101');
    expect(field.buttons.items[0].prompt).toContain('p***@example.test');
    expect(field.buttons.items[0].args).toEqual({
      estimateId: EST_ID,
      expectedEditVersion: editVer,
      messageVersion: MSG_VER,
      sendMethod: 'both',
    });

    // Mismatched preview editVersion (concurrent edit between read & preview) MUST refuse quick-approve.
    mockEstimateSendPreviewForBar.mockResolvedValueOnce({
      status: 200,
      json: { editVersion: 'c'.repeat(64), messageVersion: MSG_VER, messages: { sms: 'ok', email: { subject: 's' } } },
    });
    expect(await draftSendBtn.buildDraftSendButtonField({
      estimateId: EST_ID, lane: 'green', callSid: CALL_SID, includeCall: true,
    })).toEqual({});

    // Preview blockers (blockReason, uncertainAttempt, satellitePalmCount, smsBlockReason) MUST refuse quick-approve.
    for (const blocker of [
      { blockReason: 'manual review required' },
      { uncertainAttempt: { id: 'att-1' } },
      { satellitePalmCount: 6 },
      { smsBlockReason: 'STOP on file' },
    ]) {
      mockEstimateSendPreviewForBar.mockResolvedValueOnce({
        status: 200,
        json: { editVersion: editVer, messageVersion: MSG_VER, messages: { sms: 'ok', email: { subject: 's' } }, ...blocker },
      });
      expect(await draftSendBtn.buildDraftSendButtonField({
        estimateId: EST_ID, lane: 'green', callSid: CALL_SID, includeCall: true,
      })).toEqual({});
    }

    // Call without durable commitments_recorded_at (even after finalization) MUST refuse quick-approve BEFORE calling preview.
    mockEstimateSendPreviewForBar.mockClear();
    mockCallLogs = [{ id: CALL_LOG_ID, processing_token: null, processed_at: new Date('2026-12-14T14:00:00Z'), call_outcome: 'answered', metadata: {} }];
    expect(await draftSendBtn.buildDraftSendButtonField({
      estimateId: EST_ID, lane: 'green', callSid: CALL_SID, includeCall: true,
    })).toEqual({});
    expect(mockEstimateSendPreviewForBar).not.toHaveBeenCalled();

    // Call still in-flight (processing_token present) MUST refuse quick-approve BEFORE calling preview.
    mockCallLogs = [{ id: CALL_LOG_ID, processing_token: 'tok-live', processed_at: null, call_outcome: 'answered', metadata: {} }];
    expect(await draftSendBtn.buildDraftSendButtonField({
      estimateId: EST_ID, lane: 'green', callSid: CALL_SID, includeCall: true,
    })).toEqual({});
    expect(mockEstimateSendPreviewForBar).not.toHaveBeenCalled();
    // Reprocessed call (new processing_generation ahead of old commitments_recorded_generation) MUST refuse quick-approve.
    mockCallLogs = [{
      id: CALL_LOG_ID,
      processing_token: null,
      processing_generation: 3,
      processed_at: new Date('2026-12-14T14:05:00Z'),
      call_outcome: 'answered',
      metadata: { commitments_recorded_at: '2026-12-14T14:00:05Z', commitments_recorded_generation: 2 },
    }];
    expect(await draftSendBtn.buildDraftSendButtonField({
      estimateId: EST_ID, lane: 'green', callSid: CALL_SID, includeCall: true,
    })).toEqual({});
    expect(mockEstimateSendPreviewForBar).not.toHaveBeenCalled();

    mockCallLogs = [{
      id: CALL_LOG_ID,
      processing_token: null,
      processing_generation: 2,
      processed_at: new Date('2026-12-14T14:00:00Z'),
      call_outcome: 'answered',
      metadata: { commitments_recorded_at: '2026-12-14T14:00:05Z', commitments_recorded_generation: 2 },
    }];

    // Yellow drafts MUST NOT get quick approval.
    expect(await draftSendBtn.buildDraftSendButtonField({
      estimateId: EST_ID, lane: 'yellow', callSid: CALL_SID, includeCall: true,
    })).toEqual({});
  });

  test('honors persisted object-shape text_only_contact and open Waves send_estimate email-only commitments', async () => {
    const textOnly = validGreenDraft({
      estimate_data: {
        estimatorEngine: {
          lane: 'green',
          callLogId: CALL_LOG_ID,
          operationalNotes: [{ flag: 'text_only_contact', note: 'prefers text', quote: 'just text me' }],
        },
      },
    });
    expect(draftSendBtn._private.pickPreferredSendMethod(textOnly, [])).toBe('sms');

    const est = validGreenDraft();
    const editVer = estimateEditVersion(est);
    mockEstimates.set(EST_ID, est);
    mockCommitments = [{ call_log_id: CALL_LOG_ID, channel: 'email' }];
    mockEstimateSendPreviewForBar.mockResolvedValueOnce({
      status: 200,
      json: { editVersion: editVer, messageVersion: MSG_VER, messages: { sms: 'ok', email: { subject: 's' } } },
    });

    const field = await draftSendBtn.buildDraftSendButtonField({
      estimateId: EST_ID, lane: 'green', callSid: CALL_SID, includeCall: true,
    });
    expect(field.buttons.items[0].args.sendMethod).toBe('email');
    expect(field.buttons.items[0].prompt).toContain('by email (p***@example.test)');
    expect(field.buttons.items[0].prompt).not.toContain('text');
  });

  test('visibleItems hides approve_send when estimate changes, preference changes later, turns yellow, or is sent', async () => {
    const est = validGreenDraft();
    const editVer = estimateEditVersion(est);
    const buttons = draftSendBtn.draftSendButtons({
      estimateId: EST_ID,
      expectedEditVersion: editVer,
      messageVersion: MSG_VER,
      sendMethod: 'both',
      prompt: 'Send this estimate by text (***0101) and email (p***@example.test) now?',
      callSid: CALL_SID,
      includeCall: true,
    });
    mockEstimates.set(EST_ID, est);
    let visible = await draftSendBtn.buttonHandler.visibleItems([{ id: ROW_ID, metadata: { buttons } }]);
    expect(visible.get(ROW_ID)).toEqual(['approve_send', 'call']);

    // Late email-only commitment changes preference after bell creation -> hides approve_send.
    mockCommitments = [{ call_log_id: CALL_LOG_ID, channel: 'email' }];
    visible = await draftSendBtn.buttonHandler.visibleItems([{ id: ROW_ID, metadata: { buttons } }]);
    expect(visible.get(ROW_ID)).toEqual(['call']);
    mockCommitments = [];

    // Edited price -> version mismatch hides approve_send.
    mockEstimates.set(EST_ID, validGreenDraft({ monthly_total: '49.00' }));
    visible = await draftSendBtn.buttonHandler.visibleItems([{ id: ROW_ID, metadata: { buttons } }]);
    expect(visible.get(ROW_ID)).toEqual(['call']);

    // Already sent -> hides approve_send.
    mockEstimates.set(EST_ID, validGreenDraft({ status: 'sent', sent_at: new Date('2026-12-14T16:00:00Z') }));
    visible = await draftSendBtn.buttonHandler.visibleItems([{ id: ROW_ID, metadata: { buttons } }]);
    expect(visible.get(ROW_ID)).toEqual(['call']);
  });

  test('approve_send passes pinned versions WITHOUT acknowledgeEngineReview and closes only on full delivery', async () => {
    const est = validGreenDraft();
    const editVer = estimateEditVersion(est);
    mockEstimates.set(EST_ID, est);
    mockSendEstimateFromBar.mockResolvedValueOnce({
      status: 200,
      json: {
        success: true,
        sent: true,
        partialFailure: false,
        sentChannels: ['sms', 'email'],
        failedChannels: [],
        channels: { sms: { sent: true }, email: { sent: true } },
      },
    });

    const out = await draftSendBtn.buttonHandler.run({
      row: { id: ROW_ID },
      item: {
        id: 'approve_send',
        args: { estimateId: EST_ID, expectedEditVersion: editVer, messageVersion: MSG_VER, sendMethod: 'both' },
      },
      technicianId: 'admin-1',
      claimedVersion: 'ver-1',
    });
    expect(out).toEqual({
      ok: true,
      closed: true,
      message: 'Estimate approved and sent.',
      resolution: 'Approved and sent estimate',
    });
    expect(mockMarkAdminDone).toHaveBeenCalledWith([ROW_ID], expect.objectContaining({
      by: 'admin-1', resolution: 'Approved and sent estimate', role: 'admin', expectedVersion: 'ver-1',
    }));
    expect(mockSendEstimateFromBar).toHaveBeenCalledWith({
      estimateId: EST_ID,
      body: {
        sendMethod: 'both',
        expectedEditVersion: editVer,
        messageVersion: MSG_VER,
        idempotencyKey: `bell-approve-${ROW_ID}`,
      },
    });
    expect(mockSendEstimateFromBar.mock.calls[0][0].body.acknowledgeEngineReview).toBeUndefined();
  });

  test('partial delivery keeps bell open, persists partialDeliveryPending, and reports failed channel', async () => {
    const est = validGreenDraft();
    const editVer = estimateEditVersion(est);
    mockEstimates.set(EST_ID, est);
    mockSendEstimateFromBar.mockResolvedValueOnce({
      status: 200,
      json: {
        success: true,
        sent: true,
        partialFailure: true,
        sentChannels: ['email'],
        failedChannels: ['sms'],
        channels: { email: { sent: true }, sms: { sent: false, error: 'carrier rejected' } },
      },
    });

    const out = await draftSendBtn.buttonHandler.run({
      row: { id: ROW_ID },
      item: {
        id: 'approve_send',
        args: { estimateId: EST_ID, expectedEditVersion: editVer, messageVersion: MSG_VER, sendMethod: 'both' },
      },
    });
    expect(out.ok).toBe(true);
    expect(out.keepOpen).toBe(true);
    expect(out.message).toContain('email');
    expect(out.message).toContain('sms');
    expect(mockNotificationUpdates).toHaveLength(1);
    expect(String(mockNotificationUpdates[0].patch.metadata)).toContain('partialDeliveryPending');
  });

  test('uncertain 422 outcome flags partialDeliveryPending and warns staff instead of saying nothing was sent', async () => {
    const est = validGreenDraft();
    const editVer = estimateEditVersion(est);
    mockEstimates.set(EST_ID, est);
    mockSendEstimateFromBar.mockResolvedValueOnce({
      status: 422,
      json: { sent: false, channels: { sms: { sent: false, uncertain: true } } },
    });
    const out = await draftSendBtn.buttonHandler.run({
      row: { id: ROW_ID },
      item: { id: 'approve_send', args: { estimateId: EST_ID, expectedEditVersion: editVer, messageVersion: MSG_VER, sendMethod: 'both' } },
      claimedVersion: 'ver-2',
    });
    expect(out.ok).toBe(false);
    expect(out.code).toBe('SEND_OUTCOME_UNCERTAIN');
    expect(out.message).toContain('uncertain');
    expect(mockNotificationUpdates).toHaveLength(1);
  });

  test('rejects grouped drafts, future commitment floors, and unsupported phone/in-person commitments', async () => {
    const grouped = validGreenDraft({ estimate_group_id: '00000000-0000-4000-8000-0000000000f1' });
    expect(draftSendBtn._private.draftBlockedReason(grouped)).toBe('needs_editor');

    const est = validGreenDraft();
    const futureFloor = [{ channel: 'email', due_type: 'floor', due_at: '2099-01-01T15:00:00Z' }];
    expect(draftSendBtn._private.pickPreferredSendMethod(est, futureFloor, new Date('2026-12-14T15:00:00Z'))).toBeNull();
    expect(draftSendBtn._private.pickPreferredSendMethod(est, [{ channel: 'phone' }], new Date('2026-12-14T15:00:00Z'))).toBeNull();
    expect(draftSendBtn._private.pickPreferredSendMethod(est, [{ channel: 'in_person' }], new Date('2026-12-14T15:00:00Z'))).toBeNull();
  });

  test('refuses yellow drafts (even with matching version), late preference changes, in-flight sends, and closes terminal sent', async () => {
    const base = validGreenDraft();
    const editVer = estimateEditVersion(base);
    const args = { estimateId: EST_ID, expectedEditVersion: editVer, messageVersion: MSG_VER, sendMethod: 'both' };

    // Late email-only commitment -> preference_changed refusal.
    mockEstimates.set(EST_ID, base);
    mockCommitments = [{ call_log_id: CALL_LOG_ID, channel: 'email' }];
    const prefChanged = await draftSendBtn.buttonHandler.run({ row: { id: ROW_ID }, item: { id: 'approve_send', args } });
    expect(prefChanged.ok).toBe(false);
    expect(prefChanged.code).toBe('preference_changed');
    mockCommitments = [];

    // Yellow draft with matching editVersion -> needs_editor refusal.
    const yellowEst = validGreenDraft({ estimate_data: { estimatorEngine: { lane: 'yellow', callLogId: CALL_LOG_ID } } });
    mockEstimates.set(EST_ID, yellowEst);
    const yellowOut = await draftSendBtn.buttonHandler.run({
      row: { id: ROW_ID },
      item: { id: 'approve_send', args: { ...args, expectedEditVersion: estimateEditVersion(yellowEst) } },
    });
    expect(yellowOut.ok).toBe(false);
    expect(yellowOut.code).toBe('needs_editor');

    mockEstimates.set(EST_ID, validGreenDraft({ status: 'sending' }));
    const inFlight = await draftSendBtn.buttonHandler.run({ row: { id: ROW_ID }, item: { id: 'approve_send', args } });
    expect(inFlight.ok).toBe(false);
    expect(inFlight.code).toBe('in_flight');
    expect(inFlight.close).toBeUndefined();

    mockEstimates.set(EST_ID, validGreenDraft({ status: 'sent', sent_at: new Date('2026-12-14T16:00:00Z') }));
    const already = await draftSendBtn.buttonHandler.run({
      row: { id: ROW_ID }, item: { id: 'approve_send', args }, claimedVersion: 'ver-9',
    });
    expect(already).toMatchObject({ ok: false, code: 'already_handled' });
    expect(already.close).toBeUndefined();
    expect(mockMarkAdminDone).toHaveBeenCalledWith([ROW_ID], expect.objectContaining({
      expectedVersion: 'ver-9', resolution: 'Estimate already sent',
    }));
    expect(mockSendEstimateFromBar).not.toHaveBeenCalled();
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
  test('uses draftQueuedAt for replacement drafts so old bell timestamps never trigger premature reminders', async () => {
    const now = new Date('2026-12-14T15:35:00Z'); // Mon 10:35 AM ET
    const oldDraft = {
      id: ROW_ID,
      created_at: new Date('2026-12-14T14:00:00Z'),
      metadata: { estimator_engine: true, estimateId: EST_ID, draftQueuedAt: '2026-12-14T15:00:00Z' },
    };
    const replacedDraft = {
      id: '00000000-0000-4000-8000-0000000000b2',
      created_at: new Date('2026-12-14T14:00:00Z'),
      metadata: { estimator_engine: true, estimateId: EST_ID, draftQueuedAt: '2026-12-14T15:20:00Z' },
    };
    const due = draftReminder._private.dueItems([oldDraft, replacedDraft], now);
    expect(due.map((i) => i.row.id)).toEqual([ROW_ID]);

    mockEstimates.set(EST_ID, validGreenDraft());
    expect(await draftReminder._private.stillWaiting(due)).toHaveLength(1);

    mockEstimates.set(EST_ID, validGreenDraft({ status: 'sent', sent_at: new Date('2026-12-14T15:30:00Z') }));
    expect(await draftReminder._private.stillWaiting(due)).toHaveLength(0);
  });

  test('skips outside Mon-Sat 8 AM - 6 PM ET', async () => {
    const sun = await draftReminder.runDraftReviewReminder({ now: new Date('2026-12-13T15:00:00Z') });
    expect(sun).toEqual({ skipped: true, reason: 'quiet_hours' });
    const evening = await draftReminder.runDraftReviewReminder({ now: new Date('2026-12-15T00:00:00Z') });
    expect(evening).toEqual({ skipped: true, reason: 'quiet_hours' });
  });

  test('widened 30-min reminder catches held/blocked lead_webhook web drafts and skips clean, won, or superseded leads', async () => {
    const now = new Date('2026-12-14T16:00:00Z');
    const LEAD_HELD = '00000000-0000-4000-8000-0000000000d1';
    const LEAD_BLOCKED = '00000000-0000-4000-8000-0000000000d2';
    const LEAD_CLEAN = '00000000-0000-4000-8000-0000000000d3';
    const LEAD_WON = '00000000-0000-4000-8000-0000000000d4';
    const LEAD_SUPERSEDED = '00000000-0000-4000-8000-0000000000d5';
    const EST_HELD = '00000000-0000-4000-8000-0000000000e1';
    const EST_BLOCKED = '00000000-0000-4000-8000-0000000000e2';
    const EST_CLEAN = '00000000-0000-4000-8000-0000000000e3';
    const EST_WON = '00000000-0000-4000-8000-0000000000e4';
    const EST_SUPERSEDED = '00000000-0000-4000-8000-0000000000e5';
    const CUST_SUPERSEDED = '00000000-0000-4000-8000-0000000000f5';

    const bell = (id, leadId) => ({
      id,
      category: 'new_lead',
      created_at: new Date('2026-12-14T15:00:00Z'),
      metadata: { triggerKey: 'new_lead', payload: { leadId } },
    });
    const due = draftReminder._private.dueItems([
      bell('00000000-0000-4000-8000-000000000011', LEAD_HELD),
      bell('00000000-0000-4000-8000-000000000012', LEAD_BLOCKED),
      bell('00000000-0000-4000-8000-000000000013', LEAD_CLEAN),
      bell('00000000-0000-4000-8000-000000000014', LEAD_WON),
      bell('00000000-0000-4000-8000-000000000015', LEAD_SUPERSEDED),
    ], now);
    expect(due).toHaveLength(5);

    mockLeads.clear();
    mockEstimates.clear();
    mockSentCustomerEstimates = [];
    mockLeads.set(LEAD_HELD, { id: LEAD_HELD, status: 'new', converted_at: null, estimate_id: EST_HELD, customer_id: null });
    mockLeads.set(LEAD_BLOCKED, { id: LEAD_BLOCKED, status: 'new', converted_at: null, estimate_id: EST_BLOCKED, customer_id: null });
    mockLeads.set(LEAD_CLEAN, { id: LEAD_CLEAN, status: 'new', converted_at: null, estimate_id: EST_CLEAN, customer_id: null });
    mockLeads.set(LEAD_WON, { id: LEAD_WON, status: 'won', converted_at: null, estimate_id: EST_WON, customer_id: null });
    mockLeads.set(LEAD_SUPERSEDED, { id: LEAD_SUPERSEDED, status: 'contacted', converted_at: null, estimate_id: EST_SUPERSEDED, customer_id: CUST_SUPERSEDED });

    const webEst = (id, estimate_data, extra = {}) => ({
      id,
      source: 'lead_webhook',
      status: 'draft',
      sent_at: null,
      archived_at: null,
      accepted_at: null,
      declined_at: null,
      customer_id: null,
      created_at: new Date('2026-12-14T15:00:00Z'),
      estimate_data,
      ...extra,
    });
    mockEstimates.set(EST_HELD, webEst(EST_HELD, { automation: { draftEstimateAutomation: { status: 'manual_review_required', quoteRequired: true } } }));
    mockEstimates.set(EST_BLOCKED, webEst(EST_BLOCKED, { automation: { draftEstimateAutomation: { status: 'generated', quoteRequired: false }, autoSend: { blockedAt: '2026-12-14T15:30:00Z', blockedReason: 'disallowed_review_reasons' } } }));
    mockEstimates.set(EST_CLEAN, webEst(EST_CLEAN, { automation: { draftEstimateAutomation: { status: 'generated', quoteRequired: false } } }));
    mockEstimates.set(EST_WON, webEst(EST_WON, { automation: { autoSend: { blockedAt: '2026-12-14T15:30:00Z', blockedReason: 'disallowed_review_reasons' } } }));
    mockEstimates.set(EST_SUPERSEDED, webEst(EST_SUPERSEDED, { automation: { draftEstimateAutomation: { status: 'manual_review_required', quoteRequired: true } } }, {
      customer_id: CUST_SUPERSEDED,
      property_id: '00000000-0000-4000-8000-0000000000aa',
      address: '100 Main St, Parrish, FL 34219',
    }));
    mockSentCustomerEstimates = [{
      id: '00000000-0000-4000-8000-0000000000e9',
      customer_id: CUST_SUPERSEDED,
      owner_customer_id: CUST_SUPERSEDED,
      property_id: '00000000-0000-4000-8000-0000000000aa',
      address: '100 Main St, Parrish, FL 34219',
      created_at: new Date('2026-12-14T15:10:00Z'),
      sent_at: new Date('2026-12-14T15:11:00Z'),
      handed_off_at: new Date('2026-12-14T15:11:00Z'),
      accepted_at: null,
    }];

    const waiting = await draftReminder._private.stillWaiting(due, now);
    expect(waiting.map((w) => w.leadId)).toEqual([LEAD_HELD, LEAD_BLOCKED]);

    // A suppressed send (sent_at with NO delivery/acceptance witness) or a delivered quote for a DIFFERENT
    // property must NOT suppress the held-draft reminder.
    mockSentCustomerEstimates = [
      {
        id: '00000000-0000-4000-8000-0000000000ea',
        customer_id: CUST_SUPERSEDED,
        owner_customer_id: CUST_SUPERSEDED,
        property_id: '00000000-0000-4000-8000-0000000000aa',
        address: '100 Main St, Parrish, FL 34219',
        sent_at: new Date('2026-12-14T15:11:00Z'),
        handed_off_at: null,
        first_handed_off_at: null,
        delivered_at_history: [],
        anchor_handed_off_at: null,
        accept_witness_at: null,
      },
      {
        id: '00000000-0000-4000-8000-0000000000eb',
        customer_id: CUST_SUPERSEDED,
        owner_customer_id: CUST_SUPERSEDED,
        property_id: '00000000-0000-4000-8000-0000000000bb',
        address: '999 Other Rd, Sarasota, FL 34236',
        sent_at: new Date('2026-12-14T15:12:00Z'),
        handed_off_at: new Date('2026-12-14T15:12:00Z'),
      },
    ];
    const notSuppressed = await draftReminder._private.stillWaiting(due, now);
    expect(notSuppressed.map((w) => w.leadId)).toEqual([LEAD_HELD, LEAD_BLOCKED, LEAD_SUPERSEDED]);

    // A same-property quote delivered AFTER the inherited draft's created_at (15:00Z) but BEFORE a newer
    // inquiry's bell (15:20Z) must NOT suppress the newer inquiry's 30-min reminder.
    const laterInquiryBell = {
      id: '00000000-0000-4000-8000-000000000016',
      category: 'new_lead',
      created_at: new Date('2026-12-14T15:20:00Z'),
      metadata: { triggerKey: 'new_lead', payload: { leadId: LEAD_SUPERSEDED } },
    };
    mockSentCustomerEstimates = [{
      id: '00000000-0000-4000-8000-0000000000ec',
      customer_id: CUST_SUPERSEDED,
      owner_customer_id: CUST_SUPERSEDED,
      property_id: '00000000-0000-4000-8000-0000000000aa',
      address: '100 Main St, Parrish, FL 34219',
      sent_at: new Date('2026-12-14T15:11:00Z'),
      handed_off_at: new Date('2026-12-14T15:11:00Z'),
    }];
    const dueLater = draftReminder._private.dueItems([laterInquiryBell], now);
    const keptLater = await draftReminder._private.stillWaiting(dueLater, now);
    expect(keptLater.map((w) => w.leadId)).toEqual([LEAD_SUPERSEDED]);
  });

  test('catches unlinked blocked/generation_failed web shells via draftEstimateId, anchors timing to est.created_at, and dedupes per estimate', async () => {
    const now = new Date('2026-12-14T16:00:00Z'); // Mon 11:00 AM ET
    const LEAD_SHELL = '00000000-0000-4000-8000-0000000000d6';
    const LEAD_ATTACHED = '00000000-0000-4000-8000-0000000000d7';
    const EST_SHELL = '00000000-0000-4000-8000-0000000000e6';
    const EST_RECENT = '00000000-0000-4000-8000-0000000000e7';

    mockLeads.clear();
    mockEstimates.clear();
    mockSentCustomerEstimates = [];
    // Unlinked shell: lead.estimate_id is null, bell carries draftEstimateId.
    mockLeads.set(LEAD_SHELL, { id: LEAD_SHELL, status: 'new', converted_at: null, estimate_id: null, customer_id: null });
    // Attached call lead: older call bell (10:00 AM ET) plus newer web draft (10:45 AM ET -> only 15m old at 11:00 AM).
    mockLeads.set(LEAD_ATTACHED, { id: LEAD_ATTACHED, status: 'new', converted_at: null, estimate_id: EST_RECENT, customer_id: null });

    mockEstimates.set(EST_SHELL, {
      id: EST_SHELL,
      source: 'lead_webhook',
      status: 'draft',
      sent_at: null,
      archived_at: null,
      accepted_at: null,
      declined_at: null,
      customer_id: null,
      created_at: new Date('2026-12-14T15:00:00Z'), // 10:00 AM ET (60m old)
      estimate_data: { automation: { draftEstimateAutomation: { status: 'generation_failed' } } },
    });
    mockEstimates.set(EST_RECENT, {
      id: EST_RECENT,
      source: 'lead_webhook',
      status: 'draft',
      sent_at: null,
      archived_at: null,
      accepted_at: null,
      declined_at: null,
      customer_id: null,
      created_at: new Date('2026-12-14T15:45:00Z'), // 10:45 AM ET (only 15m old at 11:00 AM!)
      estimate_data: { automation: { draftEstimateAutomation: { status: 'manual_review_required', quoteRequired: true } } },
    });

    const shellBell = {
      id: '00000000-0000-4000-8000-000000000021',
      category: 'new_lead',
      created_at: new Date('2026-12-14T15:00:00Z'),
      metadata: { triggerKey: 'new_lead', payload: { leadId: LEAD_SHELL, draftEstimateId: EST_SHELL } },
    };
    const oldAttachedBell = {
      id: '00000000-0000-4000-8000-000000000022',
      category: 'new_lead',
      created_at: new Date('2026-12-14T15:00:00Z'),
      metadata: { triggerKey: 'new_lead', payload: { leadId: LEAD_ATTACHED } },
    };
    const due = draftReminder._private.dueItems([shellBell, oldAttachedBell], now);
    expect(due).toHaveLength(2);

    // At 11:00 AM ET: unlinked shell (60m old) IS caught; attached call bell whose draft is only 15m old is NOT triggered early.
    const waitingAt11 = await draftReminder._private.stillWaiting(due, now);
    expect(waitingAt11.map((w) => w.estimateId)).toEqual([EST_SHELL]);

    // At 11:20 AM ET (35m after EST_RECENT created_at): both old bell and newer web bell resolve to EST_RECENT,
    // preferredBellFirst puts the web bell with matching draftEstimateId first, and draftClaim dedupes per estimate.
    const at1120 = new Date('2026-12-14T16:20:00Z');
    const webAttachedBell = {
      id: '00000000-0000-4000-8000-000000000023',
      category: 'new_lead',
      created_at: new Date('2026-12-14T15:45:00Z'),
      metadata: { triggerKey: 'new_lead', payload: { leadId: LEAD_ATTACHED, draftEstimateId: EST_RECENT } },
    };
    const dueAt1120 = draftReminder._private.dueItems([oldAttachedBell, webAttachedBell], at1120);
    const waitingAt1120 = await draftReminder._private.stillWaiting(dueAt1120, at1120);
    expect(waitingAt1120).toHaveLength(2);
    waitingAt1120.sort(draftReminder._private.preferredBellFirst);
    expect(waitingAt1120[0].row.id).toBe(webAttachedBell.id);

    const claim = draftReminder._private.draftClaim(waitingAt1120[0]);
    expect(claim.key).toBe(`draft-review-reminder:est:${EST_RECENT}`);
    expect(claim.record(at1120)).toEqual({
      [draftReminder._private.DRAFT_STAMPS]: { [EST_RECENT]: at1120.toISOString() },
    });
    const fakeConn = (foundRows) => {
      const chain = {
        where: () => chain,
        whereRaw: () => chain,
        select: () => chain,
        limit: async () => foundRows,
      };
      return () => chain;
    };
    expect(await claim.taken(fakeConn([]), at1120)).toBe(false);
    expect(await claim.taken(fakeConn([{ id: webAttachedBell.id }]), at1120)).toBe(true);
  });
});

describe('PR A: Wrong-office Admin Bell label fix for shared outbound line replies', () => {
  const bradentonTo = numbers.locations.bradenton.number;
  const bradentonCfg = numbers.findByNumber(bradentonTo);
  const mainLineTo = numbers.getOutboundNumber();
  const sarasotaTo = numbers.locations.sarasota.number;

  test('attributes reply on Bradenton shared sender (via real findByNumber) and main line to Sarasota when automated text followed a Sarasota call', async () => {
    mockPriorOutboundSms = { id: 'sms-out-1', created_at: '2026-12-14T15:05:00Z' };
    mockLatestCall = { to_phone: sarasotaTo, created_at: '2026-12-14T15:00:00Z', location: 'GBP — Sarasota' };
    const ok = await delivery.ringUnknownOfficeText({
      From: '+19415550199',
      To: bradentonTo,
      MessageSid: 'SM00000000000000000000000000000001',
      message: '100 Test Oak Way',
      numberConfig: bradentonCfg,
      customer: null,
    });
    expect(ok).toBe(true);
    expect(mockTriggerNotification).toHaveBeenCalledWith(
      'new_lead',
      expect.objectContaining({ source: 'the GBP — Sarasota line' }),
      expect.any(Object),
    );

    // Main line (domain_tracking path) resolves through resolveUnknownOfficeSource and upper-bounds by arrivedAtMs.
    mockSmsWhereCalls.length = 0;
    const arrivedMs = Date.parse('2026-12-14T15:10:00Z');
    expect(await delivery.resolveUnknownOfficeSource('+19415550199', mainLineTo, 'wavespestcontrol.com', arrivedMs))
      .toBe('the GBP — Sarasota line');
    expect(mockSmsWhereCalls.some((w) => w.table === 'sms_log' && w.col === 'created_at' && w.op === '<=' && w.val.getTime() === arrivedMs)).toBe(true);
    expect(mockSmsWhereCalls.some((w) => w.table === 'call_log' && w.col === 'created_at' && w.op === '<=')).toBe(true);
  });

  test('retains Bradenton when call happened after the automated text, was to Bradenton itself, or no prior automated text exists', async () => {
    mockPriorOutboundSms = { id: 'sms-out-1', created_at: '2026-12-14T15:05:00Z' };
    mockLatestCall = { to_phone: sarasotaTo, created_at: '2026-12-14T15:10:00Z', location: 'GBP — Sarasota' };
    await delivery.ringUnknownOfficeText({
      From: '+19415550199',
      To: bradentonTo,
      MessageSid: 'SM00000000000000000000000000000002',
      message: 'Later call',
      numberConfig: bradentonCfg,
      customer: null,
    });
    expect(mockTriggerNotification).toHaveBeenLastCalledWith(
      'new_lead',
      expect.objectContaining({ source: 'the Lakewood Ranch GBP — Bradenton office (Pest) line' }),
      expect.any(Object),
    );

    mockLatestCall = { to_phone: bradentonTo, created_at: '2026-12-14T15:00:00Z', location: 'Lakewood Ranch GBP — Bradenton office (Pest)' };
    expect(await delivery.resolveUnknownOfficeSource('+19415550199', bradentonTo, 'the Lakewood Ranch GBP — Bradenton office (Pest) line'))
      .toBe('the Lakewood Ranch GBP — Bradenton office (Pest) line');

    mockPriorOutboundSms = null;
    mockLatestCall = { to_phone: sarasotaTo, created_at: '2026-12-14T15:00:00Z', location: 'GBP — Sarasota' };
    await delivery.ringUnknownOfficeText({
      From: '+19415550198',
      To: bradentonTo,
      MessageSid: 'SM00000000000000000000000000000003',
      message: 'Cold text to Bradenton',
      numberConfig: bradentonCfg,
      customer: null,
    });
    expect(mockTriggerNotification).toHaveBeenLastCalledWith(
      'new_lead',
      expect.objectContaining({ source: 'the Lakewood Ranch GBP — Bradenton office (Pest) line' }),
      expect.any(Object),
    );
  });

  test('falls back to Bradenton office label when DB lookup fails', async () => {
    mockCallError = true;
    const ok = await delivery.ringUnknownOfficeText({
      From: '+19415550197',
      To: bradentonTo,
      MessageSid: 'SM00000000000000000000000000000004',
      message: 'Need a quote',
      numberConfig: bradentonCfg,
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

describe('PR A: Quote + assessment composer rule', () => {
  test('intent composer system prompt keeps quote + assessment requests as drafts', () => {
    expect(buildSystemPrompt()).toContain('Do NOT skip when a caller explicitly asks for a pest or lawn quote while also mentioning "assess my situation"');
  });
});
