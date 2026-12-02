'use strict';

describe('agent-control auto-run-recorder', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  it('builds structured JSONB summary objects and maps dispositions cleanly', () => {
    const rec = require('../services/agent-control/auto-run-recorder');
    expect(rec.buildSummaryObject('Auto-sent draft invoice #123')).toEqual({
      title: 'Auto-sent draft invoice #123',
      detail: 'Auto-sent draft invoice #123',
    });
    expect(rec.resolveResult('failed')).toBe('errored');
    expect(rec.resolveResult('succeeded')).toBe('succeeded');
    expect(rec.resolveDisposition('sent')).toBe('applied');
    expect(rec.resolveDisposition('moved')).toBe('applied');
    expect(rec.resolveDisposition('blocked')).toBe('rejected');
    expect(rec.resolveDisposition('held')).toBe('no_action');
  });

  it('skips silently when db lacks transaction support (unit-test safety)', async () => {
    jest.doMock('../models/db', () => jest.fn());
    const rec = require('../services/agent-control/auto-run-recorder');
    const out = await rec.recordAutonomousRun({
      workflowId: 'draft_invoice_auto_send',
      sourceRunId: 'draft-inv:1',
      summary: 'Sent invoice',
    });
    expect(out).toEqual({ recorded: false, reason: 'no_db' });
  });

  it('records succeeded workflow-only runs and strips unknown laneId', async () => {
    const mockFinish = jest.fn(async () => true);
    const mockFail = jest.fn(async () => ({}));
    const mockStartRun = jest.fn(async () => ({
      inert: false,
      id: 'run-uuid-1',
      finish: mockFinish,
      fail: mockFail,
    }));
    const mockDb = Object.assign(jest.fn(), { transaction: jest.fn(), client: {} });

    jest.doMock('../models/db', () => mockDb);
    jest.doMock('../services/agent-control/runs', () => ({ startRun: mockStartRun }));
    jest.doMock('../services/agent-control/context', () => ({
      isKnownLane: (id) => id === 'sms_draft',
    }));

    const rec = require('../services/agent-control/auto-run-recorder');
    const out = await rec.recordAutonomousRun({
      workflowId: 'zelle_bank_reconcile',
      laneId: 'unknown_fake_lane',
      sourceRunId: 'zelle:99',
      idempotencyKey: 'zelle:99',
      summary: 'Auto-applied Zelle notice',
      link: '/admin/invoices?invoiceId=inv-99',
      disposition: 'auto_applied',
    });

    expect(out).toEqual({ recorded: true, runId: 'run-uuid-1' });
    expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({
      workflowId: 'zelle_bank_reconcile',
      sourceSystem: 'portal-auto-mode',
      sourceRunId: 'zelle:99',
      idempotencyKey: 'zelle:99',
      summary: { title: 'Auto-applied Zelle notice', detail: 'Auto-applied Zelle notice' },
      link: '/admin/invoices?invoiceId=inv-99',
    }));
    expect(mockStartRun.mock.calls[0][0].laneId).toBeUndefined();
    expect(mockFinish).toHaveBeenCalledWith({
      result: 'succeeded',
      disposition: 'applied',
      summary: { title: 'Auto-applied Zelle notice', detail: 'Auto-applied Zelle notice' },
    });
    expect(mockFail).not.toHaveBeenCalled();
  });

  it('routes failed/errored outcomes through handle.fail and fails open if ledger throws', async () => {
    const mockFail = jest.fn(async () => ({ retry: false }));
    const mockStartRun = jest.fn(async () => ({
      inert: false,
      id: 'run-uuid-2',
      finish: jest.fn(),
      fail: mockFail,
    }));
    const mockDb = Object.assign(jest.fn(), { transaction: jest.fn(), client: {} });

    jest.doMock('../models/db', () => mockDb);
    jest.doMock('../services/agent-control/runs', () => ({ startRun: mockStartRun }));
    jest.doMock('../services/agent-control/context', () => ({ isKnownLane: () => false }));

    const rec = require('../services/agent-control/auto-run-recorder');
    const errOut = await rec.recordAutonomousRun({
      workflowId: 'call_estimate_auto_send',
      sourceRunId: 'call-est:5',
      result: 'failed',
      summary: 'Quote delivery failed',
    });
    expect(errOut).toEqual({ recorded: true, runId: 'run-uuid-2' });
    expect(mockFail).toHaveBeenCalledWith({
      error: 'Quote delivery failed',
      errorCode: 'execution_failed',
      retryable: false,
    });

    mockStartRun.mockRejectedValueOnce(new Error('pg unavailable'));
    const safeOut = await rec.recordAutonomousRun({
      workflowId: 'call_estimate_auto_send',
      sourceRunId: 'call-est:6',
      summary: 'Quote sent',
    });
    expect(safeOut).toEqual({ recorded: false, reason: 'ledger_error' });
  });

  it('preserves explicit legacy sourceSystem and unprefixed sourceRunId when requested', async () => {
    const mockFinish = jest.fn(async () => true);
    const mockStartRun = jest.fn(async () => ({ inert: false, id: 'run-uuid-3', finish: mockFinish }));
    const mockDb = Object.assign(jest.fn(), { transaction: jest.fn(), client: {} });

    jest.doMock('../models/db', () => mockDb);
    jest.doMock('../services/agent-control/runs', () => ({ startRun: mockStartRun }));
    jest.doMock('../services/agent-control/context', () => ({
      isKnownLane: (id) => id === 'sms_draft',
    }));

    const rec = require('../services/agent-control/auto-run-recorder');
    const out = await rec.recordAutonomousRun({
      workflowId: 'sms_gratitude_replies',
      laneId: 'sms_draft',
      sourceSystem: 'agent_decisions',
      sourceRunId: 'decision-uuid-123',
      idempotencyKey: 'agent_decisions:decision-uuid-123',
      summary: 'Auto-sent gratitude SMS',
      disposition: 'applied',
    });
    expect(out).toEqual({ recorded: true, runId: 'run-uuid-3' });
    expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({
      sourceSystem: 'agent_decisions',
      sourceRunId: 'decision-uuid-123',
      idempotencyKey: 'agent_decisions:decision-uuid-123',
      laneId: 'sms_draft',
    }));
  });
});
